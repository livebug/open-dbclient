package com.opendbclient.bridge.rpc;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.io.PipedReader;
import java.io.PipedWriter;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.BridgeServices;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.handler.ExportHandlers;
import com.opendbclient.bridge.handler.QueryHandlers;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.result.ActiveQuery;
import com.opendbclient.bridge.result.QueryResultStore;
import com.opendbclient.bridge.result.ResultColumn;

/**
 * Tests that query objects - running statements and spilled results - are isolated by tenant.
 *
 * <p>On a shared {@code --listen} server, connections already belong to the tenant that opened them.
 * Queries did not: any client could page, export, cancel or release another client's query just by
 * naming its id. These tests cover the registry rules and the protocol handlers, because the
 * property that matters for cancel and close is that authorisation happens <em>before</em> the
 * destructive step.
 *
 * <p>Lives in the {@code rpc} package deliberately: {@link RequestContext} has a package-private
 * constructor, and a real context is the only way to build an {@link ActiveQuery} without opening a
 * database. Everything else is driven through the real handlers over a pipe, as the close-authority
 * tests do, so the ordering is exercised where it actually lives.
 */
public final class QueryTenantIsolationTests {

    private QueryTenantIsolationTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("a query remembers the tenant of the request that started it",
                QueryTenantIsolationTests::activeQueryRecordsTenant);
        runner.test("a stored result is only reachable by its owning tenant",
                QueryTenantIsolationTests::storedResultIsOwned);
        runner.test("cancel authorises before stopping the statement",
                QueryTenantIsolationTests::cancelAuthorisesFirst);
        runner.test("close authorises before releasing the result",
                QueryTenantIsolationTests::releaseAuthorisesFirst);
        runner.test("a named tenant cannot probe which query ids exist",
                QueryTenantIsolationTests::namedTenantCannotProbeExistence);
        runner.test("another tenant cannot claim a query id",
                QueryTenantIsolationTests::foreignQueryIdCannotBeClaimed);
        runner.test("fetch, cancel and close are tenant checked over the protocol",
                QueryTenantIsolationTests::protocolOperationsAreChecked);
        runner.test("export authorises before it creates the target file",
                QueryTenantIsolationTests::exportAuthorisesBeforeWriting);
        runner.test("query.list only lists the caller's results",
                QueryTenantIsolationTests::listIsScopedToTenant);
        runner.test("stdio without a tenant keeps the previous semantics",
                QueryTenantIsolationTests::anonymousCallerIsUnchanged);
    }

    // ------------------------------------------------------------------
    // registry rules
    // ------------------------------------------------------------------

    private static void activeQueryRecordsTenant() {
        ActiveQuery query = new ActiveQuery("q1", "conn", context("A"));
        Assert.equal("A", query.tenantId(), "the running query records its request's tenant");
        Assert.isNull(new ActiveQuery("q2", "conn", context(null)).tenantId(),
                "an anonymous request records the anonymous tenant");
    }

    private static void storedResultIsOwned() throws IOException {
        try (BridgeServices services = services()) {
            QueryResultStore store = store("q1", "A", "row-1");
            services.queries().store("q1", "conn-a", store);

            Assert.equal(store, services.queries().require("q1", "A"), "the owner may fetch its result");
            Assert.equal(1, store.fetch(0, 10).rows().size(), "the owner sees the row");
            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().require("q1", "B")),
                    "another tenant is refused");
            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().require("q1", null)),
                    "an anonymous caller cannot read a named tenant's result");
            Assert.notNull(services.queries().require("q1", "A"),
                    "a refused fetch leaves the result available to its owner");
        }
    }

    private static void cancelAuthorisesFirst() {
        try (BridgeServices services = services()) {
            ActiveQuery running = new ActiveQuery("q-run", "conn-a", context("A"));
            services.queries().beginRunning(running);

            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().cancel("q-run", "B")),
                    "another tenant cannot cancel the query");
            Assert.that(!running.isCancelled(), "a refused cancel leaves the query running");
            Assert.equal(running, services.queries().findRunning("q-run"), "and still registered");

            services.queries().cancel("q-run", "A");
            Assert.that(running.isCancelled(), "the owning tenant may cancel it");
        }
    }

    private static void releaseAuthorisesFirst() throws IOException {
        try (BridgeServices services = services()) {
            QueryResultStore store = store("q1", "A", "row-1");
            services.queries().store("q1", "conn-a", store);

            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().release("q1", "B")),
                    "another tenant cannot close the result");
            Assert.that(!store.isClosed(), "a refused close does not delete the owner's result file");
            Assert.equal(store, services.queries().require("q1", "A"), "the result is still usable");

            services.queries().release("q1", "A");
            Assert.that(store.isClosed(), "the owner's close releases it");
            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().require("q1", "A")),
                    "after the close the owner cannot distinguish it from a foreign id");
        }
    }

    private static void namedTenantCannotProbeExistence() {
        try (BridgeServices services = services()) {
            for (String queryId : List.of("does-not-exist", "q1")) {
                Assert.equal(Protocol.ERROR_FORBIDDEN,
                        codeOf(() -> services.queries().require(queryId, "A")),
                        "fetch of an unknown id is FORBIDDEN for a named tenant");
                Assert.equal(Protocol.ERROR_FORBIDDEN,
                        codeOf(() -> services.queries().cancel(queryId, "A")),
                        "cancel of an unknown id is FORBIDDEN for a named tenant");
                Assert.equal(Protocol.ERROR_FORBIDDEN,
                        codeOf(() -> services.queries().release(queryId, "A")),
                        "close of an unknown id is FORBIDDEN for a named tenant");
            }

            // The anonymous tenant keeps the old, distinguishable answers: that is the stdio contract.
            Assert.equal(Protocol.ERROR_QUERY_NOT_FOUND,
                    codeOf(() -> services.queries().require("does-not-exist")),
                    "the anonymous caller still gets QUERY_NOT_FOUND for a missing result");
            Assert.equal(Protocol.ERROR_QUERY_NOT_FOUND,
                    codeOf(() -> services.queries().cancel("does-not-exist")),
                    "the anonymous caller still gets QUERY_NOT_FOUND for a missing query");
            services.queries().release("does-not-exist");
        }
    }

    private static void foreignQueryIdCannotBeClaimed() throws IOException {
        try (BridgeServices services = services()) {
            ActiveQuery owner = new ActiveQuery("q-shared", "conn-a", context("A"));
            services.queries().beginRunning(owner);

            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().beginRunning(new ActiveQuery("q-shared", "conn-b", context("B")))),
                    "a running id owned by A cannot be claimed by B");
            Assert.equal(owner, services.queries().findRunning("q-shared"), "A's running query is untouched");
            services.queries().endRunning("q-shared");

            QueryResultStore stored = store("q-shared", "A", "row-1");
            services.queries().store("q-shared", "conn-a", stored);
            Assert.equal(Protocol.ERROR_FORBIDDEN,
                    codeOf(() -> services.queries().beginRunning(new ActiveQuery("q-shared", "conn-b", context("B")))),
                    "a stored id owned by A cannot be executed over by B");
            QueryResultStore foreign = store("q-shared", "B", "row-2");
            try {
                Assert.equal(Protocol.ERROR_FORBIDDEN,
                        codeOf(() -> services.queries().store("q-shared", "conn-b", foreign)),
                        "a stored result owned by A cannot be overwritten by B");
            } finally {
                // The refused store() never registers the result, so its spill file is ours to close.
                foreign.close();
            }
            Assert.equal(stored, services.queries().require("q-shared", "A"), "A's result survives both attempts");
        }
    }

    // ------------------------------------------------------------------
    // protocol handlers
    // ------------------------------------------------------------------

    private static void protocolOperationsAreChecked() throws Exception {
        try (BridgeServices services = services()) {
            services.queries().store("q-fetch", "conn-a", store("q-fetch", "A", "row-1"));
            ActiveQuery running = new ActiveQuery("q-cancel", "conn-a", context("A"));
            services.queries().beginRunning(running);

            try (Harness harness = new Harness(services)) {
                harness.start();

                harness.send(frame("1", "B", Protocol.QUERY_FETCH, Json.obj("queryId", "q-fetch")));
                assertError(harness, "1", Protocol.ERROR_FORBIDDEN);

                harness.send(frame("2", "A", Protocol.QUERY_FETCH, Json.obj("queryId", "q-fetch")));
                Map<String, Object> page = awaitResult(harness, "2");
                Assert.equal(1, ((List<?>) page.get("rows")).size(), "the owner still gets its page");

                harness.send(frame("3", null, Protocol.QUERY_FETCH, Json.obj("queryId", "q-fetch")));
                assertError(harness, "3", Protocol.ERROR_FORBIDDEN);

                harness.send(frame("4", "B", Protocol.QUERY_CANCEL, Json.obj("queryId", "q-cancel")));
                assertError(harness, "4", Protocol.ERROR_FORBIDDEN);
                Assert.that(!running.isCancelled(), "a refused cancel over the protocol stops nothing");

                harness.send(frame("5", "A", Protocol.QUERY_CANCEL, Json.obj("queryId", "q-cancel")));
                Map<String, Object> cancelled = awaitResult(harness, "5");
                Assert.equal(Boolean.TRUE, cancelled.get("cancelled"), "the owner's cancel is acknowledged");
                Assert.that(running.isCancelled(), "and actually stops the query");

                harness.send(frame("6", "B", Protocol.QUERY_CLOSE, Json.obj("queryId", "q-fetch")));
                assertError(harness, "6", Protocol.ERROR_FORBIDDEN);
                Assert.notNull(services.queries().require("q-fetch", "A"),
                        "a refused close over the protocol releases nothing");

                harness.send(frame("7", "A", Protocol.QUERY_CLOSE, Json.obj("queryId", "q-fetch")));
                Map<String, Object> closed = awaitResult(harness, "7");
                Assert.equal(Boolean.TRUE, closed.get("closed"), "the owner's close is acknowledged");
            }
        }
    }

    private static void exportAuthorisesBeforeWriting() throws Exception {
        Path directory = Files.createTempDirectory("open-dbclient-tenant-export-");
        Path target = directory.resolve("result.csv");
        try (BridgeServices services = services()) {
            services.queries().store("q-export", "conn-a", store("q-export", "A", "row-1"));

            try (Harness harness = new Harness(services)) {
                harness.start();

                harness.send(frame("1", "B", Protocol.QUERY_EXPORT, Json.obj(
                        "format", "csv",
                        "filePath", target.toString(),
                        "queryId", "q-export")));
                assertError(harness, "1", Protocol.ERROR_FORBIDDEN);
                Assert.that(!Files.exists(target),
                        "a refused export must not create (or truncate) the target file");

                harness.send(frame("2", "A", Protocol.QUERY_EXPORT, Json.obj(
                        "format", "csv",
                        "filePath", target.toString(),
                        "queryId", "q-export")));
                Map<String, Object> exported = awaitResult(harness, "2");
                Assert.equal(1L, exported.get("rows"), "the owner exports the stored row");
                Assert.that(Files.exists(target), "the owner's export writes the file");
            }
        } finally {
            deleteTree(directory);
        }
    }

    private static void listIsScopedToTenant() throws Exception {
        try (BridgeServices services = services()) {
            services.queries().store("q-a", "conn-a", store("q-a", "A", "row-a"));
            services.queries().store("q-b", "conn-b", store("q-b", "B", "row-b"));
            services.queries().store("q-anon", "conn-c", store("q-anon", null, "row-c"));
            services.queries().beginRunning(new ActiveQuery("q-run-a", "conn-a", context("A")));
            services.queries().beginRunning(new ActiveQuery("q-run-b", "conn-b", context("B")));

            try (Harness harness = new Harness(services)) {
                harness.start();

                harness.send(frame("1", "A", Protocol.QUERY_LIST, Json.obj()));
                Map<String, Object> aList = awaitResult(harness, "1");
                Assert.equal(List.of("q-a"), resultIds(aList), "A only sees its own result");
                Assert.equal(1L, aList.get("running"), "and only its own running query is counted");

                harness.send(frame("2", "B", Protocol.QUERY_LIST, Json.obj()));
                Map<String, Object> bList = awaitResult(harness, "2");
                Assert.equal(List.of("q-b"), resultIds(bList), "B only sees its own result");
                Assert.equal(1L, bList.get("running"), "and only its own running query is counted");

                harness.send(frame("3", null, Protocol.QUERY_LIST, Json.obj()));
                Map<String, Object> anonymousList = awaitResult(harness, "3");
                Assert.equal(List.of("q-anon"), resultIds(anonymousList),
                        "the anonymous tenant only sees its own result");
                Assert.equal(0L, anonymousList.get("running"), "and none of the named tenants' running queries");
            }
        }
    }

    private static void anonymousCallerIsUnchanged() throws Exception {
        try (BridgeServices services = services()) {
            services.queries().store("q-stdio", "conn-a", store("q-stdio", null, "row-1"));

            try (Harness harness = new Harness(services)) {
                harness.start();

                // No tenantId field at all, exactly what the extension sends in stdio mode.
                harness.send(frame("1", null, Protocol.QUERY_FETCH, Json.obj("queryId", "q-stdio")));
                Map<String, Object> page = awaitResult(harness, "1");
                Assert.equal(1, ((List<?>) page.get("rows")).size(), "fetch works as before");

                harness.send(frame("2", null, Protocol.QUERY_LIST, Json.obj()));
                Assert.equal(List.of("q-stdio"), resultIds(awaitResult(harness, "2")),
                        "list shows the anonymous caller its result");

                harness.send(frame("3", null, Protocol.QUERY_FETCH, Json.obj("queryId", "gone")));
                assertError(harness, "3", Protocol.ERROR_QUERY_NOT_FOUND);

                harness.send(frame("4", null, Protocol.QUERY_CLOSE, Json.obj("queryId", "q-stdio")));
                Map<String, Object> closed = awaitResult(harness, "4");
                Assert.equal(Boolean.TRUE, closed.get("closed"), "close works as before");

                harness.send(frame("5", null, Protocol.QUERY_CLOSE, Json.obj("queryId", "q-stdio")));
                Assert.equal(Boolean.TRUE, awaitResult(harness, "5").get("closed"),
                        "a repeated anonymous close stays harmless");
            }
        }
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static BridgeServices services() {
        return new BridgeServices(new ServerMetrics());
    }

    /** A context with the given tenant; its event sink goes nowhere because these requests have no reader. */
    private static RequestContext context(String tenantId) {
        return new RequestContext("test-" + REQUEST_IDS.incrementAndGet(), (method, params) -> { }, tenantId, null);
    }

    private static QueryResultStore store(String queryId, String tenantId, String firstRow) throws IOException {
        QueryResultStore store = new QueryResultStore(queryId, columns(), tenantId);
        store.appendRow(List.of(firstRow));
        return store;
    }

    private static List<ResultColumn> columns() {
        return List.of(new ResultColumn(
                "c1", "c1", null, null, null, null, "VARCHAR", Types.VARCHAR, 0, 0, true, "varchar"));
    }

    private static String frame(String id, String tenantId, String method, Map<String, Object> params) {
        Map<String, Object> frame = Json.obj("id", id, "method", method);
        if (tenantId != null) {
            frame.put("tenantId", tenantId);
        }
        frame.put("params", params);
        return Json.write(frame);
    }

    private static Map<String, Object> awaitResult(Harness harness, String id) {
        Map<String, Object> response = harness.awaitResponse(id, 5_000);
        Object ok = response.get("ok");
        if (!Boolean.TRUE.equals(ok)) {
            throw new AssertionError("expected a result for frame '" + id + "' but got " + response.get("error"));
        }
        return Json.mapValue(response, "result");
    }

    private static void assertError(Harness harness, String id, String expectedCode) {
        Map<String, Object> response = harness.awaitResponse(id, 5_000);
        Assert.equal(Boolean.FALSE, response.get("ok"), "frame '" + id + "' must fail");
        Map<String, Object> error = Json.mapValue(response, "error");
        Assert.equal(expectedCode, error.get("code"), "frame '" + id + "' error code");
    }

    private static List<String> resultIds(Map<String, Object> listResult) {
        List<String> ids = new ArrayList<>();
        for (Object entry : (List<?>) listResult.get("results")) {
            if (entry instanceof Map<?, ?> map) {
                ids.add(String.valueOf(map.get("queryId")));
            }
        }
        ids.sort(Comparator.naturalOrder());
        return ids;
    }

    private static String codeOf(Runnable action) {
        try {
            action.run();
            return null;
        } catch (RpcException failure) {
            return failure.code();
        }
    }

    private static void deleteTree(Path root) {
        if (!Files.exists(root)) {
            return;
        }
        try (var paths = Files.walk(root)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // Best-effort cleanup of a test directory.
                }
            });
        } catch (IOException ignored) {
            // Best-effort cleanup of a test directory.
        }
    }

    private static final AtomicInteger REQUEST_IDS = new AtomicInteger();

    /** Minimal in-memory pipe harness: one real server with the query and export handlers. */
    private static final class Harness implements AutoCloseable {

        private final PipedWriter clientInput = new PipedWriter();
        private final PipedInputStream capturedOutput;
        private final PipedOutputStream serverOutputPipe = new PipedOutputStream();
        private final PrintStream protocolOut;
        private final RpcServer server;
        private final Thread serverThread;
        private final Thread drainThread;
        private final List<Map<String, Object>> frames = new ArrayList<>();

        Harness(BridgeServices services) throws IOException {
            capturedOutput = new PipedInputStream(serverOutputPipe, 64 * 1024);
            protocolOut = new PrintStream(serverOutputPipe, false, StandardCharsets.UTF_8);
            server = new RpcServer(
                    new BufferedReader(new PipedReader(clientInput)),
                    protocolOut,
                    () -> {
                        try {
                            clientInput.close();
                        } catch (IOException ignored) {
                            // Unblocking is best-effort.
                        }
                    });
            QueryHandlers.register(server, services);
            ExportHandlers.register(server, services);
            server.setExitHook(() -> { });
            serverThread = new Thread(server::serve, "tenant-isolation-server");
            serverThread.setDaemon(true);
            drainThread = new Thread(this::drainFrames, "tenant-isolation-drain");
            drainThread.setDaemon(true);
        }

        void start() {
            serverThread.start();
            drainThread.start();
        }

        void send(String frame) throws IOException {
            clientInput.write(frame);
            clientInput.write('\n');
            clientInput.flush();
        }

        Map<String, Object> awaitResponse(String id, long timeoutMillis) {
            long deadline = System.currentTimeMillis() + timeoutMillis;
            while (System.currentTimeMillis() < deadline) {
                for (Map<String, Object> frame : snapshot()) {
                    if (id.equals(frame.get("id")) && frame.containsKey("ok")) {
                        return frame;
                    }
                }
                try {
                    Thread.sleep(10);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            throw new AssertionError("timed out waiting for response '" + id + "'");
        }

        private List<Map<String, Object>> snapshot() {
            synchronized (frames) {
                return new ArrayList<>(frames);
            }
        }

        private void drainFrames() {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(capturedOutput, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (line.isBlank()) {
                        continue;
                    }
                    try {
                        Map<String, Object> frame = Json.parseObject(line);
                        synchronized (frames) {
                            frames.add(frame);
                        }
                    } catch (RuntimeException malformed) {
                        // The server never writes malformed frames; ignore rather than fail here.
                    }
                }
            } catch (IOException closed) {
                // Expected when the pipe is torn down after the server stopped.
            }
        }

        @Override
        public void close() {
            server.requestStop();
            try {
                serverThread.join(3_000);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            protocolOut.flush();
            try {
                serverOutputPipe.close();
            } catch (IOException ignored) {
                // Already closed.
            }
            try {
                drainThread.join(2_000);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            try {
                clientInput.close();
            } catch (IOException ignored) {
                // Already closed.
            }
        }
    }
}
