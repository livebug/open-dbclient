package com.opendbclient.bridge.handler;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import com.opendbclient.bridge.BridgeServices;
import com.opendbclient.bridge.export.ExportService;
import com.opendbclient.bridge.export.ExportTarget;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.pool.ConnectionPool;
import com.opendbclient.bridge.result.ActiveQuery;
import com.opendbclient.bridge.result.QueryResultStore;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.result.RowReader;
import com.opendbclient.bridge.result.SqlSummary;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RequestContext;
import com.opendbclient.bridge.rpc.RpcException;
import com.opendbclient.bridge.rpc.RpcServer;

/**
 * Exports results to a file.
 *
 * <h2>Two sources, one writer</h2>
 *
 * An export can come from a result the user is already looking at, or from a query run purely to
 * export it. Both take the same path once the rows start flowing, so the file contains exactly what
 * the grid showed.
 *
 * <h2>No row ceiling</h2>
 *
 * Query execution caps how much it will hold in the display cache, but an export is the operation
 * where a user means "all of it" - asking for a table's contents and receiving a hundred thousand
 * rows without being told the rest was dropped would be the worst possible behaviour. Rows are
 * therefore streamed straight from the database into the writer, and memory stays flat regardless
 * of how much is exported.
 *
 * <h2>Re-execution is deliberate</h2>
 *
 * Exporting from a query id re-reads the spilled result rather than re-running the SQL. Exporting
 * from SQL runs it fresh. A result that has already been evicted falls back to nothing rather than
 * silently re-running a statement that may no longer return the same rows - the caller is told the
 * result is gone instead.
 */
public final class ExportHandlers {

    private static final long BORROW_TIMEOUT_MILLIS = 300_000L;
    private static final int STORED_PAGE_SIZE = 5_000;
    private static final int PROGRESS_INTERVAL = 10_000;

    private ExportHandlers() {
    }

    public static void register(RpcServer server, BridgeServices services) {
        server.register(Protocol.QUERY_EXPORT, (params, ctx) -> export(services, params, ctx));
    }

    private static Map<String, Object> export(
            BridgeServices services,
            Map<String, Object> params,
            RequestContext ctx) throws IOException, SQLException {

        String format = Json.requireStr(params, "format");
        String filePath = Json.requireStr(params, "filePath");
        String queryId = Json.str(params, "queryId");
        String sql = Json.str(params, "sql");
        Map<String, Object> options = Json.mapValue(params, "options");
        String tableName = Json.str(params, "tableName", null);

        // Identifier quoting for INSERT output. The quote character is the driver's own (a double
        // quote for PostgreSQL, a backtick for MySQL, and so on); a database that cannot quote sends
        // none and the names stay bare. Accepted both nested in the options and at the top level,
        // because the position is a caller convention rather than something the bridge depends on.
        String quote = Json.str(options, "quote", Json.str(params, "quote", null));
        if (quote != null) {
            options.put("quote", quote);
        }
        if ("sql".equalsIgnoreCase(format)) {
            applySqlDialectDefaults(services, params, ctx, options);
        }

        if (queryId == null && sql == null) {
            throw RpcException.invalidParams("either 'queryId' or 'sql' must be supplied");
        }

        // Authorise the stored result before any file-system side effect. A refused export must not
        // leave a partial file (or create its parent directories) for a result the caller does not
        // own; the registry answers FORBIDDEN for both an unknown id and another tenant's, so the
        // caller cannot use the failure to discover which ids exist.
        QueryResultStore storedResult = queryId == null ? null : services.queries().require(queryId, ctx.tenantId());

        Path target = resolveTarget(services.exportRoot(), filePath);
        Path parent = target.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }

        long startNanos = System.nanoTime();
        long exportedRows = -1L;
        long unquotedFields = 0L;
        boolean succeeded = false;
        try (ExportTarget exporter = ExportService.create(format, target, options, tableName)) {
            if (storedResult != null) {
                // The comments, if any, were read when the query that produced this result ran - they are part
                // of what was stored, so asking again here would describe the wrong moment in time.
                exportedRows = exportStoredResult(storedResult, exporter, ctx);
            } else {
                String connectionId = Json.requireStr(params, "connectionId");
                // Asked for here even when the grid was told not to: the header row is where a comment earns
                // its round trip, and 'export.useColumnRemarks' is a statement about the file being written.
                exportedRows = exportQuery(
                        services,
                        connectionId,
                        sql,
                        exporter,
                        ctx,
                        Json.bool(options, "useColumnRemarks", true));
            }
            // Read before the exporter is closed, and after every row has been written: this is the
            // earliest point at which the whole file's worth of decisions has been made.
            unquotedFields = exporter.unquotedFields();
            succeeded = true;
        } catch (IOException | SQLException | RuntimeException failure) {
            // A half-written export is worse than none: the user cannot tell whether the file is
            // complete, and will assume it is.
            deleteQuietly(target);
            throw failure;
        } finally {
            // An export runs the statement just as a query does, so it belongs in the same list of "what has
            // this bridge been running" - otherwise a slow export looks like the bridge doing nothing at all.
            services.queries().recordStatement(
                    Json.str(params, "connectionId"),
                    SqlSummary.of(sql, SqlSummary.METRICS_LIMIT),
                    TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos),
                    succeeded ? exportedRows : -1L,
                    succeeded);
            if (!succeeded) {
                Log.warn(
                        "Export from '%s' failed: %s",
                        Json.str(params, "connectionId"),
                        SqlSummary.of(sql, SqlSummary.METRICS_LIMIT));
            }
        }

        long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
        long bytes = Files.exists(target) ? Files.size(target) : 0L;
        Log.info("Exported %d row(s) to %s (%d bytes, %d ms)", exportedRows, target, bytes, elapsedMillis);

        Map<String, Object> result = Json.obj(
                "file", target.toString(),
                "format", format,
                "rows", exportedRows,
                "bytes", bytes,
                "elapsedMillis", elapsedMillis);
        if (unquotedFields > 0) {
            result.put("unquotedFields", unquotedFields);
        }
        return result;
    }

    /** Streams a previously executed result out of its spill file, already authorised by the caller. */
    private static long exportStoredResult(
            QueryResultStore store,
            ExportTarget exporter,
            RequestContext ctx) throws IOException {

        // Pin before the first page: a user paging the result in the grid, or the cache budget being
        // lowered mid-export, can otherwise close the store between two pages and fail the file
        // halfway through. The finally block releases the pin even when the export fails.
        store.pin();
        try {
            exporter.begin(store.columns());

            long exported = 0;
            int offset = 0;
            while (true) {
                QueryResultStore.Page page = store.fetch(offset, STORED_PAGE_SIZE);
                List<List<Object>> rows = page.rows();
                if (rows.isEmpty()) {
                    break;
                }
                for (List<Object> row : rows) {
                    if (ctx.isCancelled()) {
                        throw new RpcException(Protocol.ERROR_QUERY_CANCELLED, "the export was cancelled");
                    }
                    // Stored rows are already lossless; no display projection belongs in a file.
                    exporter.row(row);
                    exported++;
                }
                offset += rows.size();
                if (offset % PROGRESS_INTERVAL < STORED_PAGE_SIZE) {
                    ctx.progress(exported, page.totalRows());
                }
            }

            exporter.end();
            return exported;
        } finally {
            store.unpin();
        }
    }

    /** Runs a statement and streams its rows straight into the writer. */
    private static long exportQuery(
            BridgeServices services,
            String connectionId,
            String sql,
            ExportTarget exporter,
            RequestContext ctx,
            boolean columnRemarks) throws SQLException, IOException {

        ConnectionPool pool = services.connections().require(connectionId, ctx.tenantId());
        String queryId = services.queries().nextQueryId();
        ActiveQuery active = new ActiveQuery(queryId, connectionId, ctx);
        services.queries().beginRunning(active);

        try {
            Connection connection = pool.borrow(BORROW_TIMEOUT_MILLIS);
            try {
                return runExport(connection, connectionId, sql, exporter, active, columnRemarks);
            } finally {
                pool.release(connection);
            }
        } finally {
            services.queries().endRunning(queryId);
        }
    }

    private static long runExport(
            Connection connection,
            String connectionId,
            String sql,
            ExportTarget exporter,
            ActiveQuery active,
            boolean columnRemarks) throws SQLException, IOException {
        Statement statement = connection.createStatement();
        active.attach(statement);
        try {
            if (!statement.execute(sql)) {
                throw RpcException.invalidParams(
                        "the statement did not produce a result set, so there is nothing to export");
            }

            try (ResultSet rows = statement.getResultSet()) {
                List<ResultColumn> columns = columnRemarks
                        ? ResultColumn.read(rows.getMetaData(), connection, connectionId)
                        : ResultColumn.read(rows.getMetaData());
                exporter.begin(columns);

                long exported = 0;
                while (rows.next()) {
                    if (active.isCancelled()) {
                        throw new RpcException(Protocol.ERROR_QUERY_CANCELLED, "the export was cancelled");
                    }
                    exporter.row(RowReader.readRaw(rows, columns.size()));
                    exported++;
                    if (exported % PROGRESS_INTERVAL == 0) {
                        active.progress(exported);
                    }
                }

                exporter.end();
                return exported;
            }
        } finally {
            active.detach();
            try {
                statement.close();
            } catch (SQLException | RuntimeException failure) {
                Log.debug("Closing the export statement failed: %s", failure.getMessage());
            }
        }
    }

    /**
     * Fills in SQL-literal dialect defaults the caller did not specify.
     *
     * <p>MySQL-family servers treat backslash as an escape character unless
     * {@code NO_BACKSLASH_ESCAPES} is set, so an unescaped {@code C:\temp} changes the value when
     * the script is loaded. The source connection's product name is the only dialect signal the
     * bridge has; an explicit {@code backslashEscapes} option always wins.
     */
    private static void applySqlDialectDefaults(
            BridgeServices services, Map<String, Object> params, RequestContext ctx,
            Map<String, Object> options) {
        if (options.containsKey("backslashEscapes")) {
            return;
        }
        String connectionId = Json.str(params, "connectionId");
        if (connectionId == null) {
            return;
        }
        try {
            String product = services.connections().capabilities(connectionId, ctx.tenantId())
                    .databaseProductName();
            if (product == null) {
                return;
            }
            String normalized = product.toLowerCase(Locale.ROOT);
            if (normalized.contains("mysql") || normalized.contains("mariadb") || normalized.contains("tidb")) {
                options.put("backslashEscapes", Boolean.TRUE);
            }
        } catch (RuntimeException ignored) {
            // The result may outlive its connection; without capabilities the portable default holds.
        }
    }

    /**
     * Resolves the export target and, when a root is configured (the {@code --export-root} flag),
     * requires it to stay under that root.
     *
     * <p>The normalized absolute path check rejects {@code ..} traversal. A second check follows
     * symlinks for the nearest existing ancestor (or the target itself), so a link inside the root
     * cannot be used to write outside it either.
     */
    static Path resolveTarget(Path exportRoot, String filePath) {
        Path target = Path.of(filePath).toAbsolutePath().normalize();
        if (exportRoot == null) {
            return target;
        }
        Path root = exportRoot.toAbsolutePath().normalize();
        if (!target.startsWith(root)) {
            throw outsideExportRoot();
        }
        try {
            Path realRoot = root.toRealPath();
            Path existing = target;
            while (existing != null && !Files.exists(existing)) {
                existing = existing.getParent();
            }
            if (existing == null || !existing.toRealPath().startsWith(realRoot)) {
                throw outsideExportRoot();
            }
        } catch (IOException unresolvable) {
            // The root or an ancestor vanished or cannot be resolved; the normalized prefix check is
            // the strongest statement that can be made in that state.
        }
        return target;
    }

    private static RpcException outsideExportRoot() {
        return new RpcException(Protocol.ERROR_FORBIDDEN,
                "the export target is outside the configured export root");
    }

    private static void deleteQuietly(Path target) {
        try {
            Files.deleteIfExists(target);
        } catch (IOException failure) {
            Log.debug("Could not remove the partial export %s: %s", target, failure.getMessage());
        }
    }
}
