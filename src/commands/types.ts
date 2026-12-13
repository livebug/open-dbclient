import * as vscode from 'vscode';

import type { JdbcBridge } from '../bridge/JdbcBridge';
import type { ConnectionStore } from '../model/ConnectionStore';
import type { DriverManager } from '../driver/DriverManager';
import type { ConnectionService } from '../service/ConnectionService';
import type { ConnectionTemplates } from '../features/connection-form/ConnectionTemplates';
import type { ExportService } from '../service/ExportService';
import type { MetadataService } from '../service/MetadataService';
import type { SqlEditorBinding } from '../service/SqlEditorBinding';
import type { QueryHistoryStore } from '../features/history/QueryHistoryStore';
import type { MetadataCache } from '../features/completion/metadataCache';
import type { VariableService } from '../features/variables/VariableService';
import type { DatabaseTreeProvider } from '../features/metadata-tree/DatabaseTreeProvider';
import type { VirtualDocumentProvider } from '../util/VirtualDocuments';
import type { WritebackGate } from '../sql/validateWriteback';

/**
 * Everything the commands need.
 *
 * Collected into one interface and threaded through explicitly rather than pulled from module-level
 * singletons: it makes the dependency graph visible, and it means a command module can be reasoned
 * about without knowing what the rest of the extension happens to have created.
 */
export interface CommandDependencies {
  readonly context: vscode.ExtensionContext;
  readonly extensionUri: vscode.Uri;
  readonly bridge: JdbcBridge;
  readonly store: ConnectionStore;
  readonly connections: ConnectionService;
  readonly metadata: MetadataService;
  readonly drivers: DriverManager;
  readonly exportService: ExportService;
  readonly templates: ConnectionTemplates;
  readonly history: QueryHistoryStore;
  readonly metadataCache: MetadataCache;
  readonly variables: VariableService;
  readonly tree: DatabaseTreeProvider;
  readonly binding: SqlEditorBinding;
  readonly virtualDocuments: VirtualDocumentProvider;
  /**
   * The SQL analyzer's statement gate, forwarded to the result panel.
   *
   * Undefined when the analyzer is off or has no binary, which is the default install. The gate reads
   * its own availability at call time, so a window that enables the setting mid-session starts
   * checking on the next copy rather than needing a reload.
   */
  readonly analyzer?: WritebackGate;
}
