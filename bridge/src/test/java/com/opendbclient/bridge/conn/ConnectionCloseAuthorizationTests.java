package com.opendbclient.bridge.conn;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.io.PipedReader;
import java.io.PipedWriter;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.BridgeServices;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.handler.ConnectionHandlers;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.pool.ConnectionPool;
import com.opendbclient.bridge.result.QueryResultStore;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;
import com.opendbclient.bridge.rpc.RpcServer;
import com.opendbclient.bridge.rpc.ServerMetrics;

/**
 * Tests that {@code connection.close} authorises before it destroys anything.
 *
 * <p>The defect: the handler cancelled running queries and released cached results first and only
 * then asked the registry to close, where ownership is checked. A caller from another tenant was
 * therefore refused <em>after</em> the damage was done. These tests drive the real handler through
 * a real {@link RpcServer} over pipes, because the ordering only exists in the handler and mocking
 * it would test the mock.
 *
 * <p>Lives in the {@code conn} package so it can use {@link ConnectionRegistry#registerEntry}, the
 * existing seam that installs an open connection without a real driver.
 */
public final class ConnectionCloseAuthorizationTests {

    private ConnectionCloseAuthorizationTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("a refused close does not release the owner's results",
                ConnectionCloseAuthorizationTests::refusedCloseLeavesResultsAlone);
        runner.test("closing an id that is not open reaps leftovers and reports closed=false",
                ConnectionCloseAuthorizationTests::missingConnectionIsHarmless);
    }

    /**
     * Tenant B tries to close tenant A's connection. The answer must be FORBIDDEN and the query
     * results must still be readable afterwards; the owner's later close must still work.
     */
    private static void refusedCloseLeavesResultsAlone() throws Exception {
        BridgeServices services = new BridgeServices(new ServerMetrics());
        try {
            services.connections().registerEntry("c", pool(), DatabaseCapabilities.unknown(), "A");
            services.queries().store("q1", "c", new QueryResultStore("q1", List.of()));

            try (Harness harness = new Harness(services)) {
                harness.start();

                harness.send(closeFrame("1", "B"));
                Map<String, Object> error = harness.errorOf(harness.awaitResponse("1", 5_000));
                Assert.equal(Protocol.ERROR_FORBIDDEN, error.get("code"), "another tenant is refused");
                Assert.notNull(services.queries().require("q1"),
                        "a refused close must not release the owner's cached results");
                Assert.that(services.connections().isOpen("c"),
                        "a refused close must not close the owner's connection");

                harness.send(closeFrame("2", "A"));
                Map<String, Object> result = harness.resultOf(harness.awaitResponse("2", 5_000));
                Assert.equal(Boolean.TRUE, result.get("closed"), "the owning tenant may close it");
                Assert.equal(1, ((List<?>) result.get("releasedResults")).size(),
                        "the authorised close releases the results it owns");
                Assert.equal(Protocol.ERROR_QUERY_NOT_FOUND,
                        codeOf(() -> services.queries().require("q1")),
                        "the result is gone after the authorised close");
                Assert.that(!services.connections().isOpen("c"), "the connection is gone");
            }
        } finally {
            services.close();
        }
    }

    /**
     * A second close must stay harmless. There is no owner left to authorise against, so the
     * previous behaviour is preserved: leftovers are reaped and {@code closed=false} is returned.
     */
    private static void missingConnectionIsHarmless() throws Exception {
        BridgeServices services = new BridgeServices(new ServerMetrics());
        try {
            try (Harness harness = new Harness(services)) {
                harness.start();
                harness.send(closeFrame("1", "A"));
                Map<String, Object> result = harness.resultOf(harness.awaitResponse("1", 5_000));
                Assert.equal(Boolean.FALSE, result.get("closed"),
                        "closing a connection that is not open reports closed=false, as before");
            }
        } finally {
            services.close();
        }
    }

    private static String closeFrame(String id, String tenantId) {
        return Json.write(Json.obj(
                "id", id,
                "method", Protocol.CONNECTION_CLOSE,
                "tenantId", tenantId,
                "params", Json.obj("connectionId", "c")));
    }

    private static ConnectionPool pool() {
        // The factory is never called: these tests exercise close ordering, not borrowing.
        return new ConnectionPool("c", () -> null, 1, 1, 0L, 0L);
    }

    private static String codeOf(Runnable action) {
        try {
            action.run();
            return null;
        } catch (RpcException failure) {
            return failure.code();
        }
    }

    /** Minimal in-memory pipe harness: one real server, one real handler set, parsed responses. */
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
            ConnectionHandlers.register(server, services);
            server.setExitHook(() -> { });
            serverThread = new Thread(server::serve, "close-auth-server");
            serverThread.setDaemon(true);
            drainThread = new Thread(this::drainFrames, "close-auth-drain");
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

        Map<String, Object> resultOf(Map<String, Object> response) {
            return Json.mapValue(response, "result");
        }

        Map<String, Object> errorOf(Map<String, Object> response) {
            return Json.mapValue(response, "error");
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
