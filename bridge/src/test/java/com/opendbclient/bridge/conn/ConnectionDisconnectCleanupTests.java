package com.opendbclient.bridge.conn;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.io.StringReader;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.BridgeServices;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.pool.ConnectionPool;
import com.opendbclient.bridge.result.QueryResultStore;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.rpc.RpcServer;
import com.opendbclient.bridge.rpc.ServerMetrics;

/**
 * A client that disconnects from a shared {@code --listen} server must not leave its DB session
 * behind. Its connections, pinned transactions, cached results and health subscription all belong
 * to that connection and are released by the server's close hook.
 */
public final class ConnectionDisconnectCleanupTests {

    private ConnectionDisconnectCleanupTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("a dropped client releases its connection, transaction, result and health subscription",
                ConnectionDisconnectCleanupTests::droppedClientReleasesResources);
    }

    private static void droppedClientReleasesResources() throws Exception {
        List<FakeConnection> created = new ArrayList<>();
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        try (BridgeServices services = new BridgeServices(new ServerMetrics())) {
            services.connections().registerEntry("c", pool(created), DatabaseCapabilities.unknown(), "A");
            services.connections().beginTransaction("c", 0L, "A");

            QueryResultStore store = new QueryResultStore("q", columns(), "A");
            store.appendRow(List.of("row-1"));
            services.queries().store("q", "c", store);

            RpcServer server = new RpcServer(
                    new BufferedReader(new StringReader("")),
                    new PrintStream(output, true, StandardCharsets.UTF_8));
            services.registerHandlers(server);
            services.health().subscribe(server, 5_000L);
            server.trackConnection("c");

            Assert.that(services.health().isSubscribed(), "health is subscribed before the drop");
            server.serve();

            Assert.that(!services.connections().isOpen("c"), "the connection is closed with the client");
            Assert.equal(1, created.get(0).rollbacks, "the pinned transaction was rolled back");
            Assert.that(store.isClosed(), "the cached result was released");
            Assert.that(!services.health().isSubscribed(), "the health subscription was removed");
            Assert.equal(0, server.ownedConnections().size(), "the connection is no longer tracked");
        }
    }

    private static List<ResultColumn> columns() {
        return List.of(new ResultColumn(
                "c1", "c1", null, null, null, null, "VARCHAR", Types.VARCHAR, 0, 0, true, "varchar"));
    }

    private static ConnectionPool pool(List<FakeConnection> created) {
        return new ConnectionPool("c", () -> {
            FakeConnection fake = new FakeConnection();
            created.add(fake);
            return fake.connection;
        }, 1, 1, 0L, 0L);
    }

    /** A minimal proxied connection; only the calls the pool and transaction registry make. */
    private static final class FakeConnection {

        final Connection connection;
        boolean autoCommit = true;
        int commits;
        int rollbacks;
        int closes;

        FakeConnection() {
            connection = (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(),
                    new Class<?>[] { Connection.class },
                    (proxy, method, args) -> switch (method.getName()) {
                        case "getAutoCommit" -> autoCommit;
                        case "setAutoCommit" -> {
                            autoCommit = (Boolean) args[0];
                            yield null;
                        }
                        case "commit" -> {
                            commits++;
                            yield null;
                        }
                        case "rollback" -> {
                            rollbacks++;
                            yield null;
                        }
                        case "close" -> {
                            closes++;
                            yield null;
                        }
                        case "isClosed" -> false;
                        case "isValid" -> true;
                        default -> throw new UnsupportedOperationException(method.getName());
                    });
        }
    }
}
