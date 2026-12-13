package com.opendbclient.bridge.handler;

import java.io.IOException;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import com.opendbclient.bridge.BridgeServices;
import com.opendbclient.bridge.conn.TransactionRegistry;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.result.ActiveQuery;
import com.opendbclient.bridge.result.QueryResultStore;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.result.RowReader;
import com.opendbclient.bridge.result.SqlSummary;
import com.opendbclient.bridge.result.ValueConverter;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RequestContext;
import com.opendbclient.bridge.rpc.RpcException;
import com.opendbclient.bridge.rpc.RpcServer;

/**
 * Query execution, paging and cancellation.
 *
 * <h2>One statement per request</h2>
 *
 * The extension splits a script into individual statements before sending them. That is not an
 * arbitrary division of labour: it means each statement gets its own result, its own error, and its
 * own timing, which is what a user running a script actually wants to see. It also avoids the
 * ambiguity of drivers that report only the last result of a multi-statement batch.
 *
 * <h2>Results are read once and spilled</h2>
 *
 * A statement's rows are consumed completely - up to a configurable ceiling - into a
 * {@link QueryResultStore} before the connection is returned to the pool. This keeps the connection
 * hold time proportional to reading the data rather than to how long the user browses it, and it
 * means the display never depends on a server-side cursor staying open.
 */
public final class QueryHandlers {

    /** How long to wait for a pooled connection before giving up. */
    private static final long BORROW_TIMEOUT_MILLIS = 60_000L;

    private static final int DEFAULT_PAGE_SIZE = 200;
    private static final int MAX_PAGE_SIZE = 10_000;

    /** Rows read before a result set is truncated when the caller does not say otherwise. */
    private static final int DEFAULT_MAX_ROWS = 100_000;

    /** How often to report progress while reading a large result. */
    private static final int PROGRESS_INTERVAL = 5_000;

    private QueryHandlers() {
    }

    public static void register(RpcServer server, BridgeServices services) {
        server.register(Protocol.QUERY_EXECUTE, (params, ctx) -> execute(services, params, ctx));
        server.register(Protocol.QUERY_FETCH, (params, ctx) -> fetch(services, params, ctx));
        server.register(Protocol.QUERY_CANCEL, (params, ctx) -> cancel(services, params, ctx));
        server.register(Protocol.QUERY_CLOSE, (params, ctx) -> release(services, params, ctx));
        server.register(Protocol.QUERY_LIST, (params, ctx) -> list(services, ctx));
    }

    // ------------------------------------------------------------------
    // execute
    // ------------------------------------------------------------------

    private static Map<String, Object> execute(
            BridgeServices services,
            Map<String, Object> params,
            RequestContext ctx) throws IOException, SQLException {

        String connectionId = Json.requireStr(params, "connectionId");
        String sql = Json.requireStr(params, "sql");
        int pageSize = clamp(Json.intValue(params, "pageSize", DEFAULT_PAGE_SIZE), 1, MAX_PAGE_SIZE);
        // Zero means "no ceiling", which a user can ask for deliberately.
        int maxRows = Math.max(0, Json.intValue(params, "maxRows", DEFAULT_MAX_ROWS));
        int fetchSize = Json.intValue(params, "fetchSize", 0);
        // Absent means no: reading a column's comment costs a metadata round trip per table, which on a slow
        // driver is the expensive part of the query. Callers that display comments ask for them.
        boolean columnRemarks = Json.bool(params, "columnRemarks", false);

        // Prefer an identifier supplied by the caller. The extension needs the id before execution
        // starts, otherwise a query that is still running cannot be named and therefore cannot be
        // cancelled - the identifier would only arrive with the result it was needed to abort.
        String queryId = Json.str(params, "queryId");
        if (queryId == null || queryId.isBlank()) {
            queryId = services.queries().nextQueryId();
        }

        ActiveQuery active = new ActiveQuery(queryId, connectionId, ctx);
        services.queries().beginRunning(active);

        // One line naming the statement before it runs, so a user watching the log knows what the bridge is
        // doing while it is doing it - which is the question that matters when something takes minutes.
        // Debug rather than info: this is developer output, and the extension writes its own line at info
        // with the connection's user-facing name instead.
        Log.debug("Executing on '%s': %s", connectionId, logSummary(sql));

        long startNanos = System.nanoTime();
        try {
            Execution execution;
            try (TransactionRegistry.StatementConnection connection =
                    services.connections().acquire(connectionId, BORROW_TIMEOUT_MILLIS, ctx.tenantId())) {
                try {
                    execution = runStatement(connection.connection(), sql, active, maxRows, fetchSize, columnRemarks, connectionId);
                } catch (IOException failure) {
                    // A disk problem is not a database problem, and reporting it as one would send the
                    // user looking in the wrong place.
                    throw new RpcException(Protocol.ERROR_IO,
                            "Could not store the query results: " + failure.getMessage(), null, 0, failure);
                }
            }

            long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
            services.queries().recordCompletion(elapsedMillis, summarize(sql));
            services.queries().recordStatement(
                    connectionId,
                    summarize(sql),
                    elapsedMillis,
                    execution.hasResultSet() ? execution.store().rowCount() : execution.updateCount(),
                    true);
            Log.debug("Done on '%s' in %d ms: %s", connectionId, elapsedMillis, summarize(sql));

            if (!execution.hasResultSet()) {
                return Json.obj(
                        "queryId", queryId,
                        "hasResultSet", Boolean.FALSE,
                        "updateCount", execution.updateCount(),
                        "elapsedMillis", elapsedMillis);
            }

            QueryResultStore store = execution.store();
            services.queries().store(queryId, connectionId, store);
            QueryResultStore.Page page = store.fetch(0, pageSize);

            Map<String, Object> payload = Json.obj(
                    "queryId", queryId,
                    "hasResultSet", Boolean.TRUE,
                    "columns", columnsPayload(store.columns()),
                    "rows", displayRows(page),
                    "offset", page.offset(),
                    "totalRows", page.totalRows(),
                    "truncated", execution.truncated(),
                    "elapsedMillis", elapsedMillis);
            if (execution.truncated()) {
                payload.put("truncatedAt", maxRows);
            }
            return payload;
        } catch (Throwable failure) {
            services.queries().recordFailure();
            // Recorded as well as counted: the statement that failed is the one somebody will go looking
            // for, and a failure count on its own says nothing about which SQL produced it.
            services.queries().recordStatement(
                    connectionId,
                    summarize(sql),
                    TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos),
                    -1L,
                    false);
            Log.warn("Statement failed on '%s': %s (%s)", connectionId, summarize(sql), failure.getMessage());
            throw failure;
        } finally {
            services.queries().endRunning(queryId);
        }
    }

    /**
     * Executes one statement and drains its result set.
     *
     * <p>The statement is attached to the {@link ActiveQuery} before execution so a cancellation that
     * arrives while the database is still computing can reach {@code Statement.cancel()}. Attaching
     * afterwards would make a long-running statement uncancellable precisely when cancellation
     * matters most.
     */
    private static Execution runStatement(
            Connection connection,
            String sql,
            ActiveQuery active,
            int maxRows,
            int fetchSize,
            boolean columnRemarks,
            String connectionId) throws SQLException, IOException {

        Statement statement = connection.createStatement();
        active.attach(statement);
        try {
            if (fetchSize > 0) {
                try {
                    statement.setFetchSize(fetchSize);
                } catch (SQLException | RuntimeException failure) {
                    // Purely a performance hint; some drivers reject any value at all.
                    Log.debug("The driver refused a fetch size of %d: %s", fetchSize, failure.getMessage());
                }
            }

            if (!statement.execute(sql)) {
                return Execution.update(statement.getUpdateCount());
            }

            try (ResultSet rows = statement.getResultSet()) {
                List<ResultColumn> columns = columnRemarks
                        ? ResultColumn.read(rows.getMetaData(), connection, connectionId)
                        : ResultColumn.read(rows.getMetaData());
                // The tenant recorded on the running query owns the spilled rows too: every later
                // fetch, export or close by query id is authorised against it.
                QueryResultStore store = new QueryResultStore(active.queryId(), columns, active.tenantId());

                long count = 0;
                boolean truncated = false;
                boolean completed = false;
                try {
                    while (rows.next()) {
                        if (active.isCancelled()) {
                            throw new RpcException(Protocol.ERROR_QUERY_CANCELLED, "the query was cancelled");
                        }
                        if (maxRows > 0 && count >= maxRows) {
                            truncated = true;
                            break;
                        }
                        store.appendRow(RowReader.readRaw(rows, columns.size()));
                        count++;
                        if (count % PROGRESS_INTERVAL == 0) {
                            active.progress(count);
                        }
                    }
                    completed = true;
                } finally {
                    // Never leave a partially written result file behind for a query that failed.
                    if (!completed) {
                        store.close();
                    }
                }
                return Execution.rows(store, truncated);
            }
        } finally {
            active.detach();
            closeQuietly(statement);
        }
    }

    // ------------------------------------------------------------------
    // paging, cancellation, lifetime
    // ------------------------------------------------------------------

    private static Map<String, Object> fetch(BridgeServices services, Map<String, Object> params, RequestContext ctx)
            throws IOException {
        String queryId = Json.requireStr(params, "queryId");
        int offset = Math.max(0, Json.intValue(params, "offset", 0));
        int limit = clamp(Json.intValue(params, "limit", DEFAULT_PAGE_SIZE), 1, MAX_PAGE_SIZE);

        // require() checks ownership before a single row is read, so another tenant cannot page a
        // result even by guessing its id.
        QueryResultStore.Page page = services.queries().require(queryId, ctx.tenantId()).fetch(offset, limit);
        return Json.obj(
                "queryId", queryId,
                "offset", page.offset(),
                "rows", displayRows(page),
                "totalRows", page.totalRows());
    }

    private static Map<String, Object> cancel(BridgeServices services, Map<String, Object> params, RequestContext ctx) {
        String queryId = Json.requireStr(params, "queryId");
        // Ownership is checked inside the registry before Statement.cancel() runs, so a refused
        // cancel leaves the owner's query running.
        services.queries().cancel(queryId, ctx.tenantId());
        return Json.obj("queryId", queryId, "cancelled", Boolean.TRUE);
    }

    private static Map<String, Object> release(BridgeServices services, Map<String, Object> params, RequestContext ctx) {
        String queryId = Json.requireStr(params, "queryId");
        // As with cancel, the ownership check precedes the close: a refused request must not delete
        // the owner's spilled result file.
        services.queries().release(queryId, ctx.tenantId());
        return Json.obj("queryId", queryId, "closed", Boolean.TRUE);
    }

    private static Map<String, Object> list(BridgeServices services, RequestContext ctx) {
        // Only the caller's own results, and a running count for the same tenant. The metrics remain
        // process-wide because that is what the health panel reports. With no tenant id (stdio) the
        // anonymous tenant sees everything it created, exactly as before.
        List<Object> results = new ArrayList<>(services.queries().resultsPayload(ctx.tenantId()));
        return Json.obj(
                "results", results,
                "running", services.queries().runningCount(ctx.tenantId()),
                "metrics", services.queries().metricsPayload());
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static List<Object> columnsPayload(List<ResultColumn> columns) {
        List<Object> payloads = new ArrayList<>(columns.size());
        for (ResultColumn column : columns) {
            payloads.add(column.toPayload());
        }
        return payloads;
    }

    /**
     * Projects a stored page onto what the grid shows.
     *
     * <p>Rows are stored losslessly for export, so the truncation and binary description the grid
     * wants have to be applied here, at the protocol boundary. Doing it while storing would leave the
     * export with the same truncated text the display has.
     */
    private static List<Object> displayRows(QueryResultStore.Page page) {
        List<Object> rows = new ArrayList<>(page.rows().size());
        for (List<Object> row : page.rows()) {
            List<Object> projected = new ArrayList<>(row.size());
            for (Object value : row) {
                projected.add(ValueConverter.toDisplayValue(value));
            }
            rows.add(projected);
        }
        return rows;
    }

    /** Keeps the recorded slow-query summary to something that fits in a log line. */
    private static String summarize(String sql) {
        return SqlSummary.of(sql, SqlSummary.METRICS_LIMIT);
    }

    /**
     * Collapses a statement into one log line, keeping far more of it than the metrics summary does.
     *
     * Longer because the two answer different questions: the summary goes into a table cell beside a
     * duration, while a log line exists to tell somebody which statement was running - and cutting it off
     * before the interesting part (a WHERE clause, the table being written to) would defeat the purpose.
     */
    private static String logSummary(String sql) {
        return SqlSummary.of(sql, SqlSummary.LOG_LIMIT);
    }

    private static void closeQuietly(Statement statement) {
        try {
            statement.close();
        } catch (SQLException | RuntimeException failure) {
            Log.debug("Closing a statement failed: %s", failure.getMessage());
        }
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    /** Outcome of running one statement. */
    private record Execution(boolean hasResultSet, int updateCount, QueryResultStore store, boolean truncated) {

        static Execution update(int updateCount) {
            return new Execution(false, updateCount, null, false);
        }

        static Execution rows(QueryResultStore store, boolean truncated) {
            return new Execution(true, -1, store, truncated);
        }
    }
}
