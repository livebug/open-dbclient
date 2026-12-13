import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';

import { t } from '../util/i18n';
import { describeError, log } from '../util/logger';
import {
  normalizeProfile,
  profileLabel,
  type ConnectionProfile,
  type ConnectionProfileDraft,
} from './ConnectionProfile';

const STORAGE_FILE = 'connections.json';
const STORAGE_VERSION = 1;
const SECRET_PREFIX = 'open-dbclient.password.';

/**
 * Persistence for saved connections.
 *
 * Two stores with different characteristics are used together, which is the point:
 *
 * - **Profiles** go to a JSON file in global storage. They are not secret, users benefit from being
 *   able to read and copy them, and they need to travel with a settings sync.
 * - **Passwords** go to {@link vscode.SecretStorage}, which is backed by the operating system
 *   keychain. Writing them into the JSON file would put them in plain text on disk and into any
 *   backup or sync of that directory.
 *
 * The password is therefore never part of a {@link ConnectionProfile}; it is fetched separately at
 * connect time.
 */
export class ConnectionStore implements vscode.Disposable {
  private profiles: ConnectionProfile[] = [];
  private readonly emitter = new vscode.EventEmitter<void>();

  /** Fires after any change to the saved profiles. */
  readonly onDidChange = this.emitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  /** Reads profiles from disk. Safe to call more than once. */
  async load(): Promise<void> {
    const file = this.storagePath();
    try {
      const text = await readFile(file, 'utf8');
      const parsed: unknown = JSON.parse(text);
      const entries = extractEntries(parsed);
      this.profiles = entries
        .map(normalizeProfile)
        .filter((profile): profile is ConnectionProfile => profile !== undefined);
      log.info(t('Loaded {0} saved connection(s)', this.profiles.length));

      if (this.profiles.length !== entries.length) {
        log.warn(
          t(
            '{0} saved connection(s) were unusable and have been ignored',
            entries.length - this.profiles.length,
          ),
        );
      }
    } catch (error) {
      if (isMissingFile(error)) {
        this.profiles = [];
        return;
      }
      // A corrupt file must not take the extension down. It is left untouched so the user can
      // recover it by hand, and the session continues with no saved connections.
      log.error(error, t('Could not read {0}; continuing without saved connections', file));
      this.profiles = [];
      void vscode.window.showWarningMessage(
        t(
          'Open DB Client could not read its saved connections ({0}). The file was left as-is; no connections are available until it is fixed or removed.',
          file,
        ),
      );
    }
  }

  list(): readonly ConnectionProfile[] {
    return this.profiles;
  }

  find(id: string): ConnectionProfile | undefined {
    return this.profiles.find((profile) => profile.id === id);
  }

  /**
   * Looks up a profile by name, falling back to a case-insensitive match.
   *
   * Used by the `-- @connection` directive, where a user is more likely to write a human name than
   * the generated identifier.
   */
  findByName(name: string): ConnectionProfile | undefined {
    const needle = name.trim();
    if (!needle) {
      return undefined;
    }
    return (
      this.profiles.find((profile) => profile.id === needle) ??
      this.profiles.find((profile) => profileLabel(profile) === needle) ??
      this.profiles.find((profile) => profileLabel(profile).toLowerCase() === needle.toLowerCase())
    );
  }

  async add(draft: ConnectionProfileDraft): Promise<ConnectionProfile> {
    return this.enqueue(async () => {
      const previous = this.profiles;
      const profile: ConnectionProfile = { ...draft, id: draft.id ?? randomUUID() } as ConnectionProfile;
      this.profiles = [...previous, profile];
      await this.commit(previous);
      log.info(t("Added connection '{0}'", profileLabel(profile)));
      return profile;
    });
  }

  async update(draft: ConnectionProfileDraft & { id: string }): Promise<ConnectionProfile> {
    return this.enqueue(async () => {
      const existing = this.find(draft.id);
      if (!existing) {
        throw new Error(t("No saved connection with id '{0}'", draft.id));
      }
      const previous = this.profiles;
      const updated = { ...existing, ...draft } as ConnectionProfile;
      this.profiles = previous.map((profile) => (profile.id === updated.id ? updated : profile));
      await this.commit(previous);
      log.info(t("Updated connection '{0}'", profileLabel(updated)));
      return updated;
    });
  }

  async remove(id: string): Promise<void> {
    return this.enqueue(async () => {
      const existing = this.find(id);
      if (!existing) {
        return;
      }
      const previous = this.profiles;
      this.profiles = previous.filter((profile) => profile.id !== id);
      await this.commit(previous);
      // The stored password is deleted only after the removal is durable: if writing the file fails,
      // the connection is still there exactly as it was, and so is its credential. A failure here
      // leaves an unused secret behind, which is harmless and must not turn the removal into a
      // reported failure after the file already succeeded.
      try {
        await this.deletePassword(id);
      } catch (error) {
        log.debug(`Could not delete the stored password of '${id}': ${describeError(error)}`);
      }
      log.info(t("Removed connection '{0}'", profileLabel(existing)));
    });
  }

  // ------------------------------------------------------------------
  // credentials
  // ------------------------------------------------------------------

  async getPassword(id: string): Promise<string | undefined> {
    const startedAt = Date.now();
    const password = await this.context.secrets.get(SECRET_PREFIX + id);
    // The keychain is the operating system's, and on a locked or slow one this read is the largest
    // single cost of connecting - which is invisible if it is simply awaited.
    log.debug(
      t(
        "Read the stored password for '{0}' in {1} ms ({2})",
        id,
        Date.now() - startedAt,
        password === undefined ? t('nothing stored') : t('found'),
      ),
    );
    return password;
  }

  async setPassword(id: string, password: string): Promise<void> {
    const startedAt = Date.now();
    await this.context.secrets.store(SECRET_PREFIX + id, password);
    log.debug(t("Stored the password for '{0}' in {1} ms", id, Date.now() - startedAt));
  }

  async deletePassword(id: string): Promise<void> {
    const startedAt = Date.now();
    await this.context.secrets.delete(SECRET_PREFIX + id);
    log.debug(t("Deleted the stored password for '{0}' in {1} ms", id, Date.now() - startedAt));
  }

  // ------------------------------------------------------------------
  // storage
  // ------------------------------------------------------------------

  /** Serialises writes, so two saves cannot race for the same temporary file. */
  private persistChain: Promise<void> = Promise.resolve();

  storagePath(): string {
    return join(this.context.globalStorageUri.fsPath, STORAGE_FILE);
  }

  /**
   * Runs a mutation after every earlier one has finished.
   *
   * The whole mutation is queued rather than only the file write, because the snapshot a rollback
   * restores has to describe the state the write started from - and that is only true when no other
   * mutation changed `profiles` in between.
   */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.persistChain.then(work, work);
    // A failed save must not block every later one, so the chain itself always settles.
    this.persistChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Writes the current profiles and restores the snapshot when the write fails.
   *
   * Commands read the in-memory list, so leaving it changed after a failed save would show connections
   * that are not on disk - and the next successful save would then persist them after all.
   */
  private async commit(previous: readonly ConnectionProfile[]): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      this.profiles = [...previous];
      throw error;
    }
  }

  /**
   * Writes the profiles atomically.
   *
   * A rename is used rather than writing in place so an interrupted write leaves the previous file
   * intact. Losing saved connections to a crash during save would be a nasty surprise, and the
   * window between truncate and write is real. The temporary name is unique per write: the queue
   * serialises this window, but another VS Code window can be saving the same file, and a shared
   * temporary path would make the two renames collide.
   */
  private async persist(): Promise<void> {
    const startedAt = Date.now();
    const file = this.storagePath();
    const temporary = `${file}.${randomUUID()}.tmp`;
    const payload = JSON.stringify(
      {
        version: STORAGE_VERSION,
        connections: this.profiles,
      },
      null,
      2,
    );

    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, payload, 'utf8');
    await rename(temporary, file);

    log.debug(t('Wrote {0} saved connection(s) in {1} ms', this.profiles.length, Date.now() - startedAt));
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Accepts both the versioned wrapper and a bare array, so a hand-written file still loads. */
function extractEntries(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const connections = (parsed as { connections?: unknown }).connections;
    if (Array.isArray(connections)) {
      return connections;
    }
  }
  return [];
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
