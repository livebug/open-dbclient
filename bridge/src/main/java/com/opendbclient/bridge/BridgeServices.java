package com.opendbclient.bridge;

import java.nio.file.Path;
import java.util.Set;

import com.opendbclient.bridge.conn.ConnectionRegistry;
import com.opendbclient.bridge.conn.DriverLoader;
import com.opendbclient.bridge.handler.ConnectionHandlers;
import com.opendbclient.bridge.handler.DriverHandlers;
import com.opendbclient.bridge.handler.ExportHandlers;
import com.opendbclient.bridge.handler.HealthHandlers;
import com.opendbclient.bridge.handler.MetadataHandlers;
import com.opendbclient.bridge.handler.QueryHandlers;
import com.opendbclient.bridge.handler.SystemHandlers;
import com.opendbclient.bridge.health.HealthService;
import com.opendbclient.bridge.health.MetadataMetrics;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.result.QueryRegistry;
import com.opendbclient.bridge.rpc.RpcServer;
import com.opendbclient.bridge.rpc.ServerMetrics;

/**
 * Wires the bridge's subsystems together and registers their handlers.
 *
 * <p>One place names every subsystem, which keeps {@code BridgeMain} about stream plumbing and makes
 * the process-wide lifecycle explicit: everything created here is released in {@link #close()}.
 *
 * <p>The process-wide request counters are shared through {@link ServerMetrics} rather than bound to
 * any one connection, because in {@code --listen} mode many connections exist and the health panel
 * must report the whole process. Handlers are registered per connection against that connection's
 * {@link RpcServer}, so the same {@code BridgeServices} instance serves every one of them.
 */
public final class BridgeServices implements AutoCloseable {

    private final ServerMetrics metrics;
    private final DriverLoader driverLoader = new DriverLoader();
    private final ConnectionRegistry connections = new ConnectionRegistry(driverLoader);
    private final QueryRegistry queries = new QueryRegistry();
    private final MetadataMetrics metadata = new MetadataMetrics();
    private final HealthService health;

    /** Optional sandbox for export targets; {@code null} keeps the historical unrestricted path. */
    private final Path exportRoot;

    public BridgeServices(ServerMetrics metrics) {
        this(metrics, null);
    }

    public BridgeServices(ServerMetrics metrics, Path exportRoot) {
        this.metrics = metrics;
        this.exportRoot = exportRoot == null ? null : exportRoot.toAbsolutePath().normalize();
        this.health = new HealthService(connections, queries, metadata, metrics);
    }

    /** Root every export target must stay under, or {@code null} when exports are unrestricted. */
    public Path exportRoot() {
        return exportRoot;
    }

    /** Driver loading and the driver classpath. */
    public DriverLoader drivers() {
        return driverLoader;
    }

    /** Open connections and their pools. */
    public ConnectionRegistry connections() {
        return connections;
    }

    /** Running queries and their spilled results. */
    public QueryRegistry queries() {
        return queries;
    }

    /** What the metadata reads behind the tree and the grid have cost. */
    public MetadataMetrics metadata() {
        return metadata;
    }

    /** Metrics collection and push scheduling. */
    public HealthService health() {
        return health;
    }

    /** Registers every RPC handler against one connection's server. */
    public void registerHandlers(RpcServer server) {
        SystemHandlers.register(server);
        HealthHandlers.registerConfiguration(server, this);
        DriverHandlers.register(server, this);
        ConnectionHandlers.register(server, this);
        MetadataHandlers.register(server, this);
        QueryHandlers.register(server, this);
        ExportHandlers.register(server, this);
        HealthHandlers.register(server, this);
        metrics.setHandlerCount(server.handlerCount());
        // A client going away must not leave its connections, transactions, query results or health
        // subscription behind in a shared --listen server.
        server.addCloseHook(() -> releaseAfterDisconnect(server));
    }

    /** Releases everything a dropped client owned on this connection. */
    private void releaseAfterDisconnect(RpcServer server) {
        health.unsubscribe(server);
        Set<String> owned = server.ownedConnections();
        for (String connectionId : owned) {
            try {
                queries.cancelForConnection(connectionId);
                queries.releaseForConnection(connectionId);
                connections.closeForSession(connectionId);
            } catch (RuntimeException failure) {
                Log.warn("Cleanup after a dropped client failed for '%s': %s",
                        connectionId, failure.getMessage());
            } finally {
                server.untrackConnection(connectionId);
            }
        }
        if (!owned.isEmpty()) {
            Log.info("Released %d connection(s) after a client disconnected", owned.size());
        }
    }

    /**
     * Releases every resource the bridge owns.
     *
     * Order matters. Running queries are cancelled first, while their connections are still open and
     * {@code Statement.cancel()} can still reach the database. Spilled results go next, so temporary
     * files do not outlive the process. Connections are closed last, and only then are drivers
     * released - closing a connection runs driver code and needs those classes to still be reachable.
     */
    @Override
    public void close() {
        closeQuietly(health, "health monitoring");
        closeQuietly(queries, "the query registry");
        closeQuietly(connections::closeAll, "open connections");
        driverLoader.shutdown();
    }

    private static void closeQuietly(AutoCloseable resource, String what) {
        try {
            resource.close();
        } catch (Exception failure) {
            Log.warn("Shutting down %s failed: %s", what, failure.getMessage());
        }
    }
}
