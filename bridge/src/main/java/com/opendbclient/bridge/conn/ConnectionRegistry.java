package com.opendbclient.bridge.conn;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.pool.ConnectionPool;
import com.opendbclient.bridge.pool.PoolStats;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Owns the open connections, keyed by the identifier the caller chose.
 *
 * <p>Each open profile gets one {@link ConnectionPool}. With the default pool size of one that
 * is simply a long-lived connection; raising the size allows concurrent queries without
 * changing any other code.
 *
 * <p>Connections remember the tenant that opened them, and every later operation must present the
 * same tenant. This is what stops one client on a shared {@code --listen} server from using or
 * closing another client's connection. A {@code null} tenant is simply the anonymous tenant, so
 * the stdio mode (which carries no tenant id) is unchanged.
 *
 * <p>Transactions are delegated to a {@link TransactionRegistry}, which owns the {@code
 * autoCommit=false} connections pinned by {@code beginTransaction}. Keeping that state machine
 * separate is what lets it be tested against a fake {@link Connection} without opening a real
 * driver.
 */
public final class ConnectionRegistry {

    /**
     * Outcome of connecting or testing.
     *
     * @param connectionId  identifier used for subsequent requests
     * @param capabilities  what the database reported about itself
     * @param connectMillis how long establishing the connection took
     */
    public record ProbeResult(
            String connectionId,
            String driverClassName,
            DatabaseCapabilities capabilities,
            long connectMillis) {

        public Map<String, Object> toPayload() {
            return Json.obj(
                    "connectionId", connectionId,
                    "driverClassName", driverClassName,
                    "connectMillis", connectMillis,
                    "capabilities", capabilities.toPayload());
        }
    }

    /** Extra grace added to the borrow timeout during connect, on top of the login timeout. */
    private static final long CONNECT_GRACE_MILLIS = 5_000L;

    private final DriverLoader driverLoader;
    private final Map<String, Entry> entries = new ConcurrentHashMap<>();

    /**
     * One open/close monitor per connection id.
     *
     * <p>Making {@code open} atomic needs more than {@link ConcurrentHashMap#putIfAbsent} on
     * {@link #entries}: the loss of an open-vs-open race is a live pool plus its physical
     * connections that nothing will ever close, which only a JVM exit releases. The monitor is
     * per id rather than global so unrelated connections still open in parallel - a shared bridge
     * with ten heavy logins must not serialise them - and it is removed when the connection closes
     * so a long-running server does not accumulate one monitor per id ever seen.
     *
     * <p>Removal makes a fetched monitor potentially stale; every acquisition re-checks identity
     * against the map after locking and retries on the current monitor, which is what keeps two
     * opens from slipping through when a close races them.
     */
    private final Map<String, Object> openLocks = new ConcurrentHashMap<>();

    private final TransactionRegistry transactions = new TransactionRegistry();

    public ConnectionRegistry(DriverLoader driverLoader) {
        this.driverLoader = driverLoader;
    }

    /**
     * Opens a profile, reusing the existing pool when it targets the same database and belongs to
     * the same tenant.
     *
     * <p>Concurrent opens of the same id are serialised on that id's monitor: whichever arrives
     * second either reuses the pool the first one installed or, when it targets a different
     * database, closes and rebuilds it. Without that, two concurrent opens both completed the
     * whole connect and the later {@code put} silently overwrote the earlier entry, leaking its
     * pool and every physical connection in it until the JVM exited.
     */
    public ProbeResult open(ConnectionProfileSpec spec, String ownerTenantId) throws SQLException {
        String connectionId = spec.connectionId();
        while (true) {
            Object lock = openLocks.computeIfAbsent(connectionId, id -> new Object());
            synchronized (lock) {
                if (openLocks.get(connectionId) != lock) {
                    // close() replaced or dropped this monitor while this thread waited for it.
                    // Retrying on the current monitor is what prevents two opens from both
                    // proceeding after such a race.
                    continue;
                }
                try {
                    return openLocked(spec, ownerTenantId);
                } catch (SQLException | RuntimeException | Error failure) {
                    // A failed open installs no pool, so its monitor must not be kept either:
                    // otherwise every failed attempt with a fresh client-chosen id would leak a
                    // monitor, which a long-running --listen server cannot afford.
                    openLocks.remove(connectionId, lock);
                    throw failure;
                }
            }
        }
    }

    /**
     * The body of {@link #open}, always executed with this id's monitor held.
     *
     * <p>Capability detection piggybacks on the pool's first borrow rather than opening a separate
     * probe connection, so connecting costs one round trip instead of two.
     */
    private ProbeResult openLocked(ConnectionProfileSpec spec, String ownerTenantId) throws SQLException {
        Entry existing = entries.get(spec.connectionId());
        if (existing != null) {
            if (!Objects.equals(existing.ownerTenantId, ownerTenantId)) {
                throw new RpcException(Protocol.ERROR_FORBIDDEN,
                        "connection '" + spec.connectionId() + "' belongs to another tenant");
            }
            if (sameTarget(existing.spec, spec)) {
                existing.lastUsedMillis = System.currentTimeMillis();
                Log.debug("reusing open connection '%s' (no database round trip)", spec.connectionId());
                return new ProbeResult(
                        spec.connectionId(), spec.driverClassName(), existing.capabilities, 0L);
            }
            Log.debug("connection '%s' targets a different database, reopening", spec.connectionId());
            closeUnchecked(spec.connectionId());
        }

        // Logged before the work starts, so a connect that never returns - or one that fails before a
        // driver is even instantiated - still names what it was doing. `describe()` is the sanctioned
        // rendering: it carries the driver, the URL and the user, never the password.
        Log.info("opening '%s': %s (pool size %d)", spec.connectionId(), spec.describe(), spec.poolSize());

        driverLoader.require(spec.driverClassName());

        // The three parts of "how long did connecting take" have different causes and different
        // fixes - the physical connect is the database and the network, the capability probe is the
        // driver answering two dozen DatabaseMetaData questions, and the remainder is pool
        // bookkeeping and waiting for a slot. Reported as one number they cannot be told apart,
        // which is exactly the question the split answers.
        AtomicLong physicalConnectNanos = new AtomicLong();
        AtomicLong capabilitiesNanos = new AtomicLong();

        ConnectionPool pool = new ConnectionPool(
                spec.connectionId(),
                () -> {
                    long factoryStartNanos = System.nanoTime();
                    try {
                        return driverLoader.open(spec);
                    } finally {
                        physicalConnectNanos.set(System.nanoTime() - factoryStartNanos);
                    }
                },
                spec.poolSize(),
                spec.validationTimeoutSeconds(),
                TimeUnit.SECONDS.toMillis(spec.maxLifetimeSeconds()),
                TimeUnit.SECONDS.toMillis(spec.idleTimeoutSeconds()));

        long startNanos = System.nanoTime();
        DatabaseCapabilities capabilities;
        try {
            long borrowTimeoutMillis = TimeUnit.SECONDS.toMillis(Math.max(1, spec.connectTimeoutSeconds()))
                    + CONNECT_GRACE_MILLIS;
            capabilities = pool.withConnection(borrowTimeoutMillis, connection -> {
                long probeStartNanos = System.nanoTime();
                try {
                    return DatabaseCapabilities.read(connection);
                } finally {
                    capabilitiesNanos.set(System.nanoTime() - probeStartNanos);
                }
            });
        } catch (Throwable failure) {
            // Close the pool even when the first borrow failed with an Error rather than an
            // exception (a driver's static initialiser can fail, for instance). Otherwise the
            // pool is never installed in `entries` yet keeps its reserved slot and connections,
            // which nothing would ever close.
            pool.close();
            // The dispatcher reports the failure to the caller, but only the bridge can say how long
            // it spent failing, and a connect that failed after 30 s reads very differently from one
            // refused instantly.
            Log.warn("connecting '%s' failed after %d ms: %s",
                    spec.connectionId(),
                    elapsedMillis(startNanos),
                    failure.getMessage());
            if (failure instanceof SQLException sql) {
                throw sql;
            }
            if (failure instanceof Error error) {
                throw error;
            }
            throw (RuntimeException) failure;
        }
        long connectMillis = elapsedMillis(startNanos);

        entries.put(spec.connectionId(), new Entry(spec, pool, capabilities, ownerTenantId));
        Log.info("connected '%s': %s (%d ms: connect %d ms, capabilities %d ms, queue %d ms)",
                spec.connectionId(),
                capabilities.describe(),
                connectMillis,
                TimeUnit.NANOSECONDS.toMillis(physicalConnectNanos.get()),
                TimeUnit.NANOSECONDS.toMillis(capabilitiesNanos.get()),
                remainderMillis(connectMillis, physicalConnectNanos.get(), capabilitiesNanos.get()));
        return new ProbeResult(spec.connectionId(), spec.driverClassName(), capabilities, connectMillis);
    }

    /**
     * Opens a throwaway connection to validate the profile, then closes it.
     *
     * <p>Deliberately does not go through a pool: a test should leave no trace behind, and
     * registering a pool for a connection the user may immediately discard would be wrong.
     */
    public ProbeResult test(ConnectionProfileSpec spec) throws SQLException {
        // Timed and logged here as well as in {@link #open}: the form's "Test Connection" button is
        // where a slow database is first noticed, and it used to be the one path that said nothing.
        // Ahead of the driver check, so an attempt that cannot even find its driver is still named.
        Log.info("testing '%s': %s", spec.connectionId(), spec.describe());

        driverLoader.require(spec.driverClassName());

        long startNanos = System.nanoTime();
        Connection connection = null;
        try {
            connection = driverLoader.open(spec);
            DatabaseCapabilities capabilities = DatabaseCapabilities.read(connection);
            long elapsedMillis = elapsedMillis(startNanos);
            Log.info("test connection '%s' succeeded: %s (%d ms)",
                    spec.connectionId(), capabilities.describe(), elapsedMillis);
            return new ProbeResult(spec.connectionId(), spec.driverClassName(), capabilities, elapsedMillis);
        } catch (SQLException | RuntimeException failure) {
            Log.warn("test connection '%s' failed after %d ms: %s",
                    spec.connectionId(), elapsedMillis(startNanos), failure.getMessage());
            throw failure;
        } finally {
            if (connection != null) {
                try {
                    connection.close();
                } catch (SQLException failure) {
                    Log.debug("closing the test connection failed: %s", failure.getMessage());
                }
            }
        }
    }

    /** Milliseconds since a {@code System.nanoTime()} reading. */
    private static long elapsedMillis(long startNanos) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
    }

    /**
     * The elapsed time not explained by connecting or probing.
     *
     * <p>Clamped at zero because the two parts are measured around the same work but truncated
     * separately, so rounding can make them add up to one millisecond more than the total.
     */
    private static long remainderMillis(long totalMillis, long connectNanos, long capabilitiesNanos) {
        long accounted = TimeUnit.NANOSECONDS.toMillis(connectNanos)
                + TimeUnit.NANOSECONDS.toMillis(capabilitiesNanos);
        return Math.max(0L, totalMillis - accounted);
    }

    /** Looks up an open connection, failing when absent or owned by another tenant. */
    public ConnectionPool require(String connectionId, String tenantId) {
        return requireEntry(connectionId, tenantId).pool;
    }

    private Entry requireEntry(String connectionId, String tenantId) {
        Entry entry = entries.get(connectionId);
        if (entry == null) {
            throw new RpcException(Protocol.ERROR_CONNECTION_NOT_FOUND,
                    "no open connection with id '" + connectionId + "'"
                            + (entries.isEmpty() ? " (nothing is connected)" : " (open: " + entries.keySet() + ")"));
        }
        checkOwner(entry, tenantId);
        entry.lastUsedMillis = System.currentTimeMillis();
        return entry;
    }

    /** Capabilities of an open connection, subject to the same ownership check. */
    public DatabaseCapabilities capabilities(String connectionId, String tenantId) {
        Entry entry = entries.get(connectionId);
        if (entry == null) {
            throw new RpcException(Protocol.ERROR_CONNECTION_NOT_FOUND,
                    "no open connection with id '" + connectionId + "'");
        }
        checkOwner(entry, tenantId);
        return entry.capabilities;
    }

    public boolean isOpen(String connectionId) {
        return entries.containsKey(connectionId);
    }

    /**
     * Test seam: registers an already-open connection without driving a real driver.
     *
     * <p>Package-private so the ownership tests can exercise {@code require}/{@code close} against
     * a connection with a known owner, without opening a real database.
     */
    ConnectionRegistry registerEntry(
            String connectionId, ConnectionPool pool, DatabaseCapabilities capabilities, String ownerTenantId) {
        ConnectionProfileSpec spec = new ConnectionProfileSpec(
                connectionId, "test.Driver", "jdbc:test", null, null, Map.of(), 1, 30, 5, 0L, 0L);
        entries.put(connectionId, new Entry(spec, pool, capabilities, ownerTenantId));
        return this;
    }

    private static void checkOwner(Entry entry, String tenantId) {
        if (!Objects.equals(entry.ownerTenantId, tenantId)) {
            throw new RpcException(Protocol.ERROR_FORBIDDEN,
                    "connection '" + entry.spec.connectionId() + "' belongs to another tenant");
        }
    }

    // ------------------------------------------------------------------
    // transactions
    // ------------------------------------------------------------------

    /** Starts a transaction on {@code connectionId}. See {@link TransactionRegistry#begin}. */
    public Map<String, Object> beginTransaction(String connectionId, long timeoutMillis, String tenantId)
            throws SQLException {
        return transactions.begin(
                connectionId,
                require(connectionId, tenantId),
                capabilities(connectionId, tenantId).supportsTransactions(),
                timeoutMillis);
    }

    /** Commits the active transaction on {@code connectionId}. See {@link TransactionRegistry#commit}. */
    public Map<String, Object> commitTransaction(String connectionId, String tenantId) throws SQLException {
        return transactions.commit(connectionId, require(connectionId, tenantId));
    }

    /** Rolls back the active transaction on {@code connectionId}. See {@link TransactionRegistry#rollback}. */
    public Map<String, Object> rollbackTransaction(String connectionId, String tenantId) {
        return transactions.rollback(connectionId, require(connectionId, tenantId));
    }

    /** Read-only view of the active transaction. See {@link TransactionRegistry#status}. */
    public Map<String, Object> transactionStatus(String connectionId, String tenantId) {
        require(connectionId, tenantId);
        return transactions.status(connectionId);
    }

    /** Supplies the connection a statement should run on. See {@link TransactionRegistry#acquire}. */
    public TransactionRegistry.StatementConnection acquire(String connectionId, long borrowTimeoutMillis, String tenantId)
            throws SQLException {
        return transactions.acquire(connectionId, require(connectionId, tenantId), borrowTimeoutMillis);
    }

    /** Closes a connection and its pool. Returns {@code false} when it was not open. */
    public boolean close(String connectionId, String tenantId) {
        while (true) {
            Object lock = openLocks.computeIfAbsent(connectionId, id -> new Object());
            synchronized (lock) {
                if (openLocks.get(connectionId) != lock) {
                    continue;
                }
                Entry entry = entries.get(connectionId);
                if (entry == null) {
                    // Drop the monitor for an id that is not open, so a long-lived server does
                    // not keep one per id ever attempted.
                    openLocks.remove(connectionId, lock);
                    return false;
                }
                checkOwner(entry, tenantId);
                boolean closed = closeUnchecked(connectionId);
                if (closed) {
                    openLocks.remove(connectionId, lock);
                }
                return closed;
            }
        }
    }

    /**
     * Closes one connection under its open/close monitor and drops the monitor.
     *
     * <p>Used by the bulk closers below. They cannot call {@link #closeUnchecked} directly: an
     * {@code open} may be running concurrently for the same id, and closing underneath it would
     * leave the freshly installed pool behind as the next overwrite's leak.
     */
    private boolean closeUnderLock(String connectionId) {
        while (true) {
            Object lock = openLocks.computeIfAbsent(connectionId, id -> new Object());
            synchronized (lock) {
                if (openLocks.get(connectionId) != lock) {
                    continue;
                }
                boolean closed = closeUnchecked(connectionId);
                openLocks.remove(connectionId, lock);
                return closed;
            }
        }
    }

    private boolean closeUnchecked(String connectionId) {
        Entry entry = entries.remove(connectionId);
        if (entry == null) {
            return false;
        }
        transactions.endForClose(connectionId, entry.pool);
        entry.pool.close();
        Log.info("closed connection '%s'", connectionId);
        return true;
    }

    /**
     * Closes every connection backed by one of the given drivers.
     *
     * <p>Invoked when a driver jar is replaced or removed. Pooled connections hold classes from
     * the class loader that loaded them, so continuing to use them after their jar changed is
     * unsafe; forcing a reconnect is the only correct response.
     *
     * @return identifiers of the connections that were closed
     */
    public List<String> closeForDrivers(Collection<String> driverClassNames) {
        if (driverClassNames.isEmpty()) {
            return List.of();
        }
        Set<String> affected = Set.copyOf(driverClassNames);
        List<String> closedIds = new ArrayList<>();
        for (Map.Entry<String, Entry> candidate : entries.entrySet()) {
            if (affected.contains(candidate.getValue().spec.driverClassName())) {
                if (closeUnderLock(candidate.getKey())) {
                    closedIds.add(candidate.getKey());
                }
            }
        }
        return closedIds;
    }

    /** Summaries of everything currently connected, including live pool statistics. */
    public List<Map<String, Object>> list() {
        long now = System.currentTimeMillis();
        List<Map<String, Object>> result = new ArrayList<>(entries.size());
        for (Entry entry : entries.values()) {
            Map<String, Object> payload = Json.obj(
                    "connectionId", entry.spec.connectionId(),
                    "driverClassName", entry.spec.driverClassName(),
                    "url", entry.spec.url(),
                    "user", entry.spec.user(),
                    "uptimeMillis", now - entry.createdAtMillis,
                    "idleMillis", now - entry.lastUsedMillis,
                    "capabilities", entry.capabilities.toPayload(),
                    "pool", entry.pool.stats().toPayload());
            if (entry.ownerTenantId != null) {
                payload.put("tenantId", entry.ownerTenantId);
            }
            Map<String, Object> transaction = transactions.status(entry.spec.connectionId());
            payload.put("transactionActive", transaction.get("active"));
            if (Boolean.TRUE.equals(transaction.get("active"))) {
                payload.put("transactionElapsedMillis", transaction.get("elapsedMillis"));
            }
            result.add(payload);
        }
        return result;
    }

    /** Pool statistics for every open connection, for the health panel. */
    public List<PoolStats> poolStats() {
        List<PoolStats> result = new ArrayList<>(entries.size());
        for (Entry entry : entries.values()) {
            result.add(entry.pool.stats());
        }
        return result;
    }

    public int openCount() {
        return entries.size();
    }

    /** Closes every connection. Called during bridge shutdown. */
    public void closeAll() {
        for (String connectionId : List.copyOf(entries.keySet())) {
            closeUnderLock(connectionId);
        }
        transactions.close();
    }

    /**
     * Closes one connection without the tenant check.
     *
     * <p>Only for the per-connection cleanup of a dropping client in {@code --listen} mode: the
     * server tracks the ids opened over its socket and releases them when that socket closes. A
     * normal caller must go through {@link #close(String, String)}, which enforces ownership.
     */
    public boolean closeForSession(String connectionId) {
        return closeUnderLock(connectionId);
    }

    /**
     * Decides whether a reopened profile points at the same database as an existing one.
     *
     * Any difference in credentials or driver properties counts as a different target: reusing a
     * pool that was opened with the previous password would silently keep working against an
     * account the user just changed.
     */
    private static boolean sameTarget(ConnectionProfileSpec a, ConnectionProfileSpec b) {
        return a.driverClassName().equals(b.driverClassName())
                && a.url().equals(b.url())
                && Objects.equals(a.user(), b.user())
                && Objects.equals(a.password(), b.password())
                && a.properties().equals(b.properties());
    }

    private static final class Entry {

        final ConnectionProfileSpec spec;
        final ConnectionPool pool;
        final DatabaseCapabilities capabilities;
        final String ownerTenantId;
        final long createdAtMillis;
        volatile long lastUsedMillis;

        Entry(ConnectionProfileSpec spec, ConnectionPool pool, DatabaseCapabilities capabilities, String ownerTenantId) {
            this.spec = spec;
            this.pool = pool;
            this.capabilities = capabilities;
            this.ownerTenantId = ownerTenantId;
            this.createdAtMillis = System.currentTimeMillis();
            this.lastUsedMillis = this.createdAtMillis;
        }
    }
}
