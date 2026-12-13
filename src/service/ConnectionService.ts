import * as vscode from 'vscode';

import { Config, ContextKeys } from '../constants';
import { Methods } from '../bridge/protocol';
import type { JdbcBridge } from '../bridge/JdbcBridge';
import type {
  ConnectionProfileParams,
  DatabaseCapabilities,
  ProbeResult,
} from '../bridge/protocol';
import { describeError, log } from '../util/logger';
import { t } from '../util/i18n';
import type { ConnectionProfile, ConnectionState } from '../model/ConnectionProfile';
import type { ConnectionStore } from '../model/ConnectionStore';

/** A connection could not be established or was rejected by the database. */
export class ConnectionFailedError extends Error {
  constructor(
    readonly profileId: string,
    message: string,
    /** True when the failure is a missing password rather than a database rejection. */
    readonly needsCredentials = false,
  ) {
    super(message);
    this.name = 'ConnectionFailedError';
  }
}

/**
 * How long one connect attempt may take.
 *
 * Well above the bridge's default request timeout on purpose: opening a JDBC connection can involve name
 * resolution, a VPN, TLS and a database-side session start, and cutting it off earlier reports a failure
 * for a connection that the bridge then completes anyway. The driver's own `connectTimeout` is the setting
 * meant to bound a hopeless attempt; this only catches a bridge that has stopped answering.
 */
const CONNECT_TIMEOUT_MS = 120_000;

/**
 * Tracks which profiles are connected and brokers open/close.
 *
 * State lives here rather than in the tree so that every consumer - tree, status bar, SQL editor,
 * health panel - sees one consistent answer to "is this connected", and so the answer survives a
 * tree refresh.
 */
export class ConnectionService implements vscode.Disposable {
  private readonly states = new Map<string, ConnectionState>();
  /** Connects already in flight, so a double click or a retry shares one attempt instead of racing it. */
  private readonly opens = new Map<string, Promise<ProbeResult>>();
  private readonly emitter = new vscode.EventEmitter<string>();
  private readonly subscriptions: vscode.Disposable[] = [];

  /** Fires with the profile id whose state changed. */
  readonly onDidChangeState = this.emitter.event;

  constructor(
    private readonly bridge: JdbcBridge,
    private readonly store: ConnectionStore,
  ) {
    // When the bridge process is replaced, every connection it held is gone with it. Keeping stale
    // "connected" states would make the tree try to query a process that has never heard of them.
    this.subscriptions.push(
      this.bridge.onDidChangeState((state) => {
        if (state === 'stopped' || state === 'failed' || state === 'starting') {
          this.resetAll();
        }
      }),
    );
  }

  getState(profileId: string): ConnectionState {
    return this.states.get(profileId) ?? { status: 'disconnected' };
  }

  isConnected(profileId: string): boolean {
    return this.getState(profileId).status === 'connected';
  }

  /**
   * The JDBC URL of a saved profile, or undefined when it is not saved.
   *
   * Exposed for the metadata rules, which match against the URL. Putting it here rather than handing the
   * store to whoever needs it keeps the "a missing profile is not an error" decision in one place, and
   * keeps the caller from growing a second dependency for one string.
   */
  urlOf(profileId: string): string | undefined {
    return this.store.find(profileId)?.url;
  }

  /**
   * The name a user knows a connection by, or undefined when the profile is gone.
   *
   * Exists so that every line the extension logs about a read or a statement can say which connection it
   * was for. A profile id in the output channel is an identifier nobody recognises, and "which connection
   * was that?" is the first question a log is read to answer.
   */
  displayNameOf(profileId: string): string | undefined {
    return this.store.find(profileId)?.name;
  }

  /**
   * The catalog the connection is pointed at, as the driver reported it.
   *
   * Used when there is no catalog *level* in the tree: the read still has to name a catalog for a rule's
   * `${catalog}` to be filled, and a driver that cannot read across catalogs is exactly the one whose tree
   * has no level to take the name from.
   */
  catalogOf(profileId: string): string | undefined {
    const catalog = this.states.get(profileId)?.capabilities?.currentCatalog;
    return catalog === null || catalog === '' ? undefined : catalog;
  }

  /** Ids of every profile currently connected. */
  connectedIds(): string[] {
    return [...this.states.entries()]
      .filter(([, state]) => state.status === 'connected')
      .map(([id]) => id);
  }

  /**
   * Connects a profile, prompting for a password when one is needed.
   *
   * @throws ConnectionFailedError, after reporting the failure to the user unless `silent`
   */
  async connect(profile: ConnectionProfile, options?: { silent?: boolean }): Promise<ProbeResult> {
    try {
      return await this.openWithStoredCredentials(profile, options?.silent !== true);
    } catch (error) {
      if (error instanceof ConnectionFailedError && error.needsCredentials) {
        log.debug(
          t(
            "'{0}' has no usable stored password; asking for one before connecting",
            profile.name,
          ),
        );
        const prompted = await this.promptForPassword(profile);
        if (prompted === undefined) {
          throw error;
        }
        return this.open(profile, prompted, options?.silent !== true);
      }
      throw error;
    }
  }

  /**
   * Connects using a password supplied by the caller, bypassing stored credentials.
   *
   * Concurrent attempts for the same profile share the one already in flight. Two reasons: a double click
   * on "connect" is otherwise two opens, and the Java side's open is not atomic - the second could create a
   * second pool and silently replace the first. It also keeps a slow database from being retried on top of
   * itself while the first attempt is still working, which is what a user does when the button appears to
   * do nothing.
   */
  async open(
    profile: ConnectionProfile,
    password: string | undefined,
    report = true,
  ): Promise<ProbeResult> {
    const inFlight = this.opens.get(profile.id);
    if (inFlight) {
      log.debug(t("Reusing the connect to '{0}' that is already in flight", profile.name));
      return inFlight;
    }

    const attempt = this.performOpen(profile, password, report);
    this.opens.set(profile.id, attempt);
    try {
      return await attempt;
    } finally {
      if (this.opens.get(profile.id) === attempt) {
        this.opens.delete(profile.id);
      }
    }
  }

  private async performOpen(
    profile: ConnectionProfile,
    password: string | undefined,
    report: boolean,
  ): Promise<ProbeResult> {
    const startedAt = Date.now();
    this.setState(profile.id, { status: 'connecting' });
    log.info(t("Connecting to '{0}' ({1})", profile.name, profile.driverClassName));
    log.debug(
      profile.user
        ? t(
            'Connection target: {0} -> {1} as {2}',
            profile.driverClassName,
            profile.url,
            profile.user,
          )
        : t('Connection target: {0} -> {1}', profile.driverClassName, profile.url),
    );
    try {
      const result = await this.bridge.request<ProbeResult>(
        Methods.connectionOpen,
        this.toParams(profile, password),
        // Explicit rather than the 30 s default: a slow database can legitimately take minutes to accept a
        // session - a VPN handshake, a cold pool, an LDAP lookup - and timing out here is not harmless,
        // because the bridge may have opened the connection by the time the caller gives up. The driver's
        // own connect timeout is what should end a hopeless attempt, and this is the ceiling for the rest:
        // handshake, pool creation and the capability probe.
        { timeoutMs: CONNECT_TIMEOUT_MS },
      );
      const elapsedMillis = Date.now() - startedAt;
      this.setState(profile.id, {
        status: 'connected',
        capabilities: result.capabilities,
        connectedAt: Date.now(),
        connectMillis: result.connectMillis,
      });
      log.info(
        t(
          "Connected '{0}' in {1} ms: {2}",
          profile.name,
          result.connectMillis,
          result.capabilities.description,
        ),
      );
      // The bridge's figure covers the database work only - borrowing or creating a connection plus the
      // capability probe. The difference is what the extension, the JVM and the pipe added, which on a
      // bridge that has to be started is the whole startup cost. Logged separately so the two can be
      // told apart instead of being read as one slow database.
      log.debug(
        t(
          "End-to-end connect for '{0}' took {1} ms, {2} ms of it outside the database",
          profile.name,
          elapsedMillis,
          Math.max(0, elapsedMillis - result.connectMillis),
        ),
      );
      return result;
    } catch (error) {
      const message = describeError(error);
      this.setState(profile.id, { status: 'error', lastError: message });
      log.error(
        error,
        t("Could not connect to '{0}' after {1} ms", profile.name, Date.now() - startedAt),
      );
      if (report) {
        void vscode.window.showErrorMessage(
          t("Could not connect to '{0}': {1}", profile.name, message),
        );
      }
      throw error;
    }
  }

  /**
   * Validates a profile without registering it.
   *
   * Used by the connection form, where the profile may not even be saved yet.
   */
  async test(
    profile: ConnectionProfile,
    password: string | undefined,
  ): Promise<ProbeResult> {
    const startedAt = Date.now();
    log.info(t("Testing the connection to '{0}' ({1})", profile.name, profile.driverClassName));
    try {
      const result = await this.bridge.request<ProbeResult>(
        Methods.connectionTest,
        this.toParams(profile, password),
        // Testing is interactive and a wrong host can hang for a long time; fail before the user
        // gives up and retries.
        { timeoutMs: 60_000 },
      );
      log.info(
        t(
          "Connection test for '{0}' succeeded in {1} ms ({2} ms end to end): {3}",
          profile.name,
          result.connectMillis,
          Date.now() - startedAt,
          result.capabilities.description,
        ),
      );
      return result;
    } catch (error) {
      log.warn(
        t(
          "Connection test for '{0}' failed after {1} ms: {2}",
          profile.name,
          Date.now() - startedAt,
          describeError(error),
        ),
      );
      throw error;
    }
  }

  async disconnect(profileId: string): Promise<void> {
    log.debug(t("Closing connection '{0}'", profileId));
    try {
      // Unconditional close is a shutdown-shaped call: `request` would start the bridge to tell it to close
      // a connection it does not have, which is how disconnecting used to be able to spawn a JVM.
      await this.bridge.requestIfReady(Methods.connectionClose, { connectionId: profileId });
    } catch (error) {
      // A failure here usually means the bridge is already gone, which has the same outcome.
      log.debug(t("Closing connection '{0}' failed: {1}", profileId, describeError(error)));
    } finally {
      this.setState(profileId, { status: 'disconnected' });
    }
  }

  async disconnectAll(): Promise<void> {
    await Promise.all(this.connectedIds().map((id) => this.disconnect(id)));
  }

  /** The capabilities of a connected profile, if it has been connected at least once. */
  capabilities(profileId: string): DatabaseCapabilities | undefined {
    return this.states.get(profileId)?.capabilities;
  }

  /** Asks for a password and offers to remember it. Returns undefined when the user cancels. */
  async promptForPassword(profile: ConnectionProfile): Promise<string | undefined> {
    const password = await vscode.window.showInputBox({
      title: t('Password for {0}', profile.name),
      prompt: profile.user ? t('User {0}', profile.user) : undefined,
      password: true,
      ignoreFocusOut: true,
    });
    if (password === undefined) {
      return undefined;
    }

    // Only offer to save when the profile is one that would read it back.
    if (profile.savePassword && !(await this.store.getPassword(profile.id))) {
      const answer = await vscode.window.showQuickPick([t('Remember'), t('Do not remember')], {
        title: t('Remember this password?'),
        placeHolder: t('Stored in the operating system keychain'),
      });
      if (answer === t('Remember')) {
        await this.store.setPassword(profile.id, password);
      }
    }
    return password;
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private async openWithStoredCredentials(
    profile: ConnectionProfile,
    report: boolean,
  ): Promise<ProbeResult> {
    const password = profile.savePassword ? await this.store.getPassword(profile.id) : undefined;
    const requiresPassword = password === undefined && profile.savePassword;
    log.debug(
      profile.savePassword
        ? `Stored-password lookup for '${profile.name}': ${password === undefined ? 'nothing stored' : 'found'}`
        : `'${profile.name}' does not keep a stored password; connecting without one`,
    );

    if (requiresPassword) {
      // The bridge will reject this, but prompting first avoids a pointless round trip and a
      // confusing "password authentication failed" for a password the user never entered.
      throw new ConnectionFailedError(
        profile.id,
        t("A password is required for '{0}'.", profile.name),
        true,
      );
    }

    return this.open(profile, password, report);
  }

  private toParams(profile: ConnectionProfile, password: string | undefined): ConnectionProfileParams {
    const poolSize = profile.poolSize
      ?? vscode.workspace.getConfiguration().get<number>(Config.poolSize, 1);

    const params: ConnectionProfileParams = {
      connectionId: profile.id,
      driverClassName: profile.driverClassName,
      url: profile.url,
      poolSize,
    };
    if (profile.user) {
      params.user = profile.user;
    }
    if (password !== undefined) {
      params.password = password;
    }
    if (profile.properties && Object.keys(profile.properties).length > 0) {
      params.properties = { ...profile.properties };
    }
    return params;
  }

  private setState(profileId: string, state: ConnectionState): void {
    const previous = this.states.get(profileId)?.status;
    if (previous === state.status && state.status !== 'error') {
      // Refresh the details without announcing a change the UI does not need to react to.
      this.states.set(profileId, state);
      return;
    }
    this.states.set(profileId, state);
    this.emitter.fire(profileId);
    void vscode.commands.executeCommand('setContext', ContextKeys.hasActiveConnection, this.connectedIds().length > 0);
  }

  private resetAll(): void {
    if (this.states.size === 0) {
      return;
    }
    log.debug('Clearing connection state because the bridge is no longer running');
    for (const [id, state] of this.states) {
      if (state.status !== 'disconnected') {
        this.states.set(id, { status: 'disconnected', lastError: state.lastError });
        this.emitter.fire(id);
      }
    }
    void vscode.commands.executeCommand('setContext', ContextKeys.hasActiveConnection, false);
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.emitter.dispose();
  }
}
