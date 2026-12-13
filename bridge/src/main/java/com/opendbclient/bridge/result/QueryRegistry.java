package com.opendbclient.bridge.result;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Predicate;

import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Owns running queries and their spilled results.
 *
 * <p>Responsibilities that would otherwise be scattered across handlers:
 *
 * - <b>Cancellation.</b> A running query must be reachable from another request, which is only
 *   possible because the server dispatches concurrently.
 * - <b>Disk budget.</b> Spilled results are bounded by a configurable byte limit, with the
 *   least-recently-used results evicted to stay inside it. Without this, running a handful of large
 *   queries would fill the user's temporary directory and nobody would notice until the disk filled.
 * - <b>Lifetime.</b> Results are closed when their connection closes or the bridge shuts down, so
 *   temporary files do not outlive the data they came from.
 *
 * <h2>Ownership</h2>
 *
 * Every running query and stored result records the tenant that created it. All operations that
 * address one by id - fetch, cancel, close and export - are checked against that tenant before
 * anything is read, cancelled or deleted, so on a shared listen server one client cannot page,
 * export, cancel or release another client's query objects. A {@code null} tenant is the anonymous
 * tenant of stdio mode: it only matches anonymous objects, exactly as connections already behave.
 * For a named tenant an unknown id and another tenant's id produce the same {@code FORBIDDEN}, so
 * the error cannot be used to discover which ids exist; an anonymous caller keeps the historical
 * {@code QUERY_NOT_FOUND}.
 */
public final class QueryRegistry implements AutoCloseable {

    /** Byte budget used until the extension reports the user's preference. */
    private static final long DEFAULT_MAX_CACHE_BYTES = 512L * 1024 * 1024;

    /**
     * How many finished statements are remembered for the health panel.
     *
     * <p>Enough to answer "what has this thing been running" while looking at a problem, and few enough
     * that the list is never the reason a snapshot is large. The full history lives in the client that
     * asked for the statements; this is the bridge's own recent memory.
     */
    private static final int RECENT_STATEMENT_LIMIT = 20;

    private final Map<String, ActiveQuery> running = new ConcurrentHashMap<>();
    private final Map<String, QueryResultStore> results = new ConcurrentHashMap<>();
    private final Map<String, String> ownerOfResult = new ConcurrentHashMap<>();
    private final AtomicLong querySequence = new AtomicLong();

    /**
     * The last few finished statements, newest last.
     *
     * <p>Guarded by its own monitor rather than being a concurrent collection: it is a deque that is both
     * appended to and trimmed, and the trimming is the part that has to be atomic with the append.
     */
    private final java.util.Deque<Map<String, Object>> recentStatements = new java.util.ArrayDeque<>();

    private final AtomicLong completed = new AtomicLong();
    private final AtomicLong failed = new AtomicLong();
    private final AtomicLong cancelled = new AtomicLong();
    private final AtomicLong totalExecutionMillis = new AtomicLong();
    private final AtomicLong slowestExecutionMillis = new AtomicLong();
    private volatile String slowestQuerySummary;

    private volatile long maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;

    /** Generates an identifier for a new query. */
    public String nextQueryId() {
        return "q" + querySequence.incrementAndGet();
    }

    // ------------------------------------------------------------------
    // running queries
    // ------------------------------------------------------------------

    /**
     * Registers a query as running.
     *
     * <p>Ownership is decided here, from the tenant carried on the {@link ActiveQuery}, which is the
     * tenant of the request that started it. A caller-chosen id may collide with another tenant's
     * running query or stored result; that is refused rather than silently replacing it, because
     * replacing would hand the id - and with it the ability to cancel - to the second caller.
     *
     * @throws RpcException with {@code FORBIDDEN} when the id already belongs to another tenant
     */
    public void beginRunning(ActiveQuery query) {
        String queryId = query.queryId();
        while (true) {
            QueryResultStore stored = results.get(queryId);
            if (stored != null && !belongsTo(stored.tenantId(), query.tenantId())) {
                throw forbidden(queryId);
            }
            ActiveQuery existing = running.putIfAbsent(queryId, query);
            if (existing == null) {
                return;
            }
            if (!belongsTo(existing.tenantId(), query.tenantId())) {
                throw forbidden(queryId);
            }
            // The same tenant may reuse the id, as before: the newer execution replaces the entry.
            if (running.replace(queryId, existing, query)) {
                return;
            }
            // The entry vanished or was replaced while this thread waited; re-evaluate against the
            // current maps rather than overwriting a query that has just appeared.
        }
    }

    public void endRunning(String queryId) {
        running.remove(queryId);
    }

    public ActiveQuery findRunning(String queryId) {
        return running.get(queryId);
    }

    public int runningCount() {
        return running.size();
    }

    /** Running queries belonging to one tenant. A {@code null} tenant is the anonymous tenant. */
    public int runningCount(String tenantId) {
        int count = 0;
        for (ActiveQuery query : running.values()) {
            if (belongsTo(query.tenantId(), tenantId)) {
                count++;
            }
        }
        return count;
    }

    /**
     * Cancels a running query owned by {@code tenantId}.
     *
     * <p>The ownership check runs before {@link ActiveQuery#cancel()}, so a refused request has no
     * side effect at all: the statement is not interrupted and the owner's query keeps running.
     *
     * @throws RpcException with {@code QUERY_NOT_FOUND} for an anonymous caller when nothing by that
     *                      id is running, and {@code FORBIDDEN} for a named caller that does not own it
     */
    public void cancel(String queryId, String tenantId) {
        ActiveQuery query = running.get(queryId);
        if (query == null) {
            throw unavailable(queryId, tenantId, "no query with id '" + queryId + "' is currently running");
        }
        if (!belongsTo(query.tenantId(), tenantId)) {
            throw forbidden(queryId);
        }
        if (query.cancel()) {
            cancelled.incrementAndGet();
            Log.info("Cancelling query '%s'", queryId);
        }
    }

    /** Anonymous convenience overload; see {@link #cancel(String, String)}. */
    public void cancel(String queryId) {
        cancel(queryId, null);
    }

    /** Cancels everything running against a connection, used when it is disconnected. */
    public List<String> cancelForConnection(String connectionId) {
        List<String> cancelledIds = new ArrayList<>();
        for (ActiveQuery query : running.values()) {
            if (query.connectionId().equals(connectionId) && query.cancel()) {
                cancelledIds.add(query.queryId());
            }
        }
        return cancelledIds;
    }

    // ------------------------------------------------------------------
    // stored results
    // ------------------------------------------------------------------

    /**
     * Publishes a completed result, evicting older ones if the budget is exceeded.
     *
     * <p>The store carries its owning tenant. A different tenant may not publish a result under an
     * id another tenant already owns; that would silently replace rows the owner can still be
     * paging, so it is refused instead.
     *
     * @throws RpcException with {@code FORBIDDEN} when the id already belongs to another tenant
     */
    public void store(String queryId, String connectionId, QueryResultStore store) {
        results.compute(queryId, (id, existing) -> {
            if (existing != null && !belongsTo(existing.tenantId(), store.tenantId())) {
                throw forbidden(queryId);
            }
            return store;
        });
        ownerOfResult.put(queryId, connectionId);
        evictIfOverBudget(queryId);
    }

    /**
     * Looks up a stored result for {@code tenantId}, refusing one that belongs to another tenant.
     *
     * <p>The lookup happens before the returned store is touched, so a refused fetch never reads a
     * single row. The failure is {@code FORBIDDEN} rather than a distinct "not found" for named
     * tenants: the caller learns nothing about whether the id exists at all.
     *
     * @throws RpcException with {@code QUERY_NOT_FOUND} for an anonymous caller when the result is
     *                      gone, {@code FORBIDDEN} when it belongs to another tenant (or, for a
     *                      named caller, does not exist)
     */
    public QueryResultStore require(String queryId, String tenantId) {
        QueryResultStore store = results.get(queryId);
        if (store == null) {
            throw unavailable(queryId, tenantId,
                    "the results of query '" + queryId + "' are no longer available. "
                            + "They are discarded when their connection closes or when the disk budget is reached.");
        }
        if (!belongsTo(store.tenantId(), tenantId)) {
            throw forbidden(queryId);
        }
        return store;
    }

    /** Anonymous convenience overload; see {@link #require(String, String)}. */
    public QueryResultStore require(String queryId) {
        return require(queryId, null);
    }

    /**
     * Releases a stored result owned by {@code tenantId}.
     *
     * <p>The ownership check runs before the store is closed or its file deleted. An anonymous
     * caller's repeated close stays a harmless no-op as before; a named caller gets the same
     * {@code FORBIDDEN} for an unknown id and for another tenant's, so close cannot probe existence.
     */
    public void release(String queryId, String tenantId) {
        QueryResultStore store = results.get(queryId);
        if (store == null) {
            if (tenantId == null) {
                return;
            }
            throw forbidden(queryId);
        }
        if (!belongsTo(store.tenantId(), tenantId)) {
            throw forbidden(queryId);
        }
        releaseNow(queryId);
    }

    /** Anonymous convenience overload; see {@link #release(String, String)}. */
    public void release(String queryId) {
        release(queryId, null);
    }

    /** Releases every result belonging to a connection. */
    public List<String> releaseForConnection(String connectionId) {
        List<String> released = new ArrayList<>();
        for (Map.Entry<String, String> entry : ownerOfResult.entrySet()) {
            if (entry.getValue().equals(connectionId)) {
                released.add(entry.getKey());
            }
        }
        for (String queryId : released) {
            // The caller has already been authorised against the connection's owner (see
            // ConnectionHandlers), so the connection-level path releases without a per-result check.
            releaseNow(queryId);
        }
        return released;
    }

    /** Applies the configured disk budget, evicting immediately if it shrank. */
    public void setMaxCacheBytes(long bytes) {
        this.maxCacheBytes = Math.max(0, bytes);
        evictIfOverBudget(null);
    }

    public long usedCacheBytes() {
        long total = 0;
        for (QueryResultStore store : results.values()) {
            if (!store.isClosed()) {
                total += store.byteCount();
            }
        }
        return total;
    }

    // ------------------------------------------------------------------
    // metrics
    // ------------------------------------------------------------------

    public void recordCompletion(long elapsedMillis, String summary) {
        completed.incrementAndGet();
        totalExecutionMillis.addAndGet(elapsedMillis);
        if (elapsedMillis > slowestExecutionMillis.get()) {
            slowestExecutionMillis.set(elapsedMillis);
            slowestQuerySummary = summary;
        }
    }

    public void recordFailure() {
        failed.incrementAndGet();
    }

    /**
     * Remembers one finished statement.
     *
     * <p>Called for every statement that reaches a database, successful or not, because the question this
     * answers - "which SQL was it running when this happened?" - is asked most often about the one that
     * failed. It is also the only place a statement is visible to whoever is looking at the health panel:
     * the bridge does not otherwise keep the text of what it ran.
     *
     * @param rows number of rows returned or affected; negative when the statement produced no count
     */
    public void recordStatement(
            String connectionId,
            String sqlSummary,
            long elapsedMillis,
            long rows,
            boolean succeeded) {
        Map<String, Object> entry = Json.obj(
                "timestamp", System.currentTimeMillis(),
                "connectionId", connectionId == null ? "" : connectionId,
                "sql", sqlSummary,
                "elapsedMillis", elapsedMillis,
                "rows", rows,
                "succeeded", succeeded);
        synchronized (recentStatements) {
            recentStatements.addLast(entry);
            while (recentStatements.size() > RECENT_STATEMENT_LIMIT) {
                recentStatements.removeFirst();
            }
        }
    }

    /**
     * The statements remembered so far, newest first.
     *
     * <p>Newest first because the interesting one is almost always the last thing that ran, and a list that
     * has to be read to the bottom to find it is a list that gets skimmed instead.
     */
    public List<Map<String, Object>> recentStatementsPayload() {
        synchronized (recentStatements) {
            List<Map<String, Object>> payload = new ArrayList<>(recentStatements);
            java.util.Collections.reverse(payload);
            return payload;
        }
    }

    /** Snapshot for the health panel. */
    public Map<String, Object> metricsPayload() {
        long finished = completed.get();
        Map<String, Object> payload = Json.obj(
                "running", running.size(),
                "completed", finished,
                "failed", failed.get(),
                "cancelled", cancelled.get(),
                "storedResults", results.size(),
                "cachedBytes", usedCacheBytes(),
                "maxCacheBytes", maxCacheBytes,
                "averageMillis", finished == 0 ? 0L : totalExecutionMillis.get() / finished,
                "slowestMillis", slowestExecutionMillis.get());
        if (slowestQuerySummary != null) {
            payload.put("slowestQuery", slowestQuerySummary);
        }
        return payload;
    }

    /**
     * Per-result detail, for the cache section of the health panel.
     *
     * <p>Unfiltered on purpose: this is the process-wide view the health panel shows, aggregate data
     * about the whole bridge rather than any one caller's query objects.
     */
    public List<Map<String, Object>> resultsPayload() {
        return resultsPayloadOf(store -> true);
    }

    /**
     * Per-result detail for one tenant, used by {@code query.list} so a shared listen server lists
     * only the caller's results. A {@code null} tenant is the anonymous tenant, which in stdio mode
     * is every result there is - so stdio output is unchanged.
     */
    public List<Map<String, Object>> resultsPayload(String tenantId) {
        return resultsPayloadOf(store -> belongsTo(store.tenantId(), tenantId));
    }

    private List<Map<String, Object>> resultsPayloadOf(Predicate<QueryResultStore> include) {
        List<Map<String, Object>> payloads = new ArrayList<>(results.size());
        long now = System.currentTimeMillis();
        for (QueryResultStore store : results.values()) {
            if (!include.test(store)) {
                continue;
            }
            QueryResultStore.ResultMeta meta = store.meta();
            payloads.add(Json.obj(
                    "queryId", meta.queryId(),
                    "connectionId", ownerOfResult.getOrDefault(meta.queryId(), null),
                    "rows", meta.rowCount(),
                    "bytes", meta.byteCount(),
                    "columns", meta.columns().size(),
                    "ageMillis", now - meta.createdAtMillis(),
                    "idleMillis", now - meta.lastAccessedMillis()));
        }
        return payloads;
    }

    @Override
    public void close() {
        for (ActiveQuery query : running.values()) {
            query.cancel();
        }
        running.clear();

        for (String queryId : new ArrayList<>(results.keySet())) {
            releaseNow(queryId);
        }
    }

    // ------------------------------------------------------------------
    // internals
    // ------------------------------------------------------------------

    /**
     * The single place a result is removed and closed.
     *
     * <p>Callers either hold the ownership proof (the tenant check in {@link #release}, the
     * connection check that precedes {@link #releaseForConnection}) or are internal maintenance
     * paths: eviction and shutdown, which act on the registry's own behalf.
     */
    private void releaseNow(String queryId) {
        QueryResultStore store = results.remove(queryId);
        ownerOfResult.remove(queryId);
        if (store != null) {
            store.close();
        }
    }

    /** Tenant equality, where {@code null} is the anonymous tenant rather than a wildcard. */
    private static boolean belongsTo(String ownerTenantId, String tenantId) {
        return Objects.equals(ownerTenantId, tenantId);
    }

    /** The failure for an id another tenant owns; deliberately says nothing about the object. */
    private static RpcException forbidden(String queryId) {
        return new RpcException(Protocol.ERROR_FORBIDDEN,
                "query '" + queryId + "' is not accessible to this tenant");
    }

    /**
     * The failure for an id the caller cannot use.
     *
     * <p>A named tenant gets the same {@code FORBIDDEN} whether the object exists or not, so the
     * reply cannot be used to probe which query ids exist on the shared server. An anonymous caller
     * (stdio, no {@code tenantId}) keeps the historical {@code QUERY_NOT_FOUND}, which is what the
     * extension relies on when a result it still displays has been evicted.
     */
    private static RpcException unavailable(String queryId, String tenantId, String missingMessage) {
        if (tenantId == null) {
            return new RpcException(Protocol.ERROR_QUERY_NOT_FOUND, missingMessage);
        }
        return forbidden(queryId);
    }

    /**
     * Brings the cache back inside its budget by discarding the least recently used results.
     *
     * @param justStored a query id that must never be evicted, so a result is not thrown away in the
     *                   same breath as being published
     */
    private void evictIfOverBudget(String justStored) {
        long total = usedCacheBytes();
        if (total <= maxCacheBytes) {
            return;
        }

        // Entries rather than values: release() is keyed by the map key, and relying on every store's
        // own queryId matching its key would turn a naming mismatch into a silent no-op eviction.
        List<Map.Entry<String, QueryResultStore>> candidates = new ArrayList<>(results.entrySet());
        // A pinned store is being read right now (an export is streaming it). Closing it to free bytes
        // would turn that export into an error halfway through the file, so pinned results are not
        // eviction candidates; the budget is allowed to stay exceeded rather than break a live read.
        candidates.removeIf((entry) -> entry.getValue().isClosed()
                || entry.getKey().equals(justStored)
                || entry.getValue().isPinned());
        // Oldest access first: the result nobody has looked at for longest is the safest to drop.
        candidates.sort(Comparator.comparingLong((entry) -> entry.getValue().meta().lastAccessedMillis()));

        for (Map.Entry<String, QueryResultStore> entry : candidates) {
            if (total <= maxCacheBytes) {
                break;
            }
            long freed = entry.getValue().byteCount();
            Log.debug("Evicting result '%s' (%d bytes) to stay within the cache budget", entry.getKey(), freed);
            releaseNow(entry.getKey());
            total -= freed;
        }

        if (total > maxCacheBytes) {
            Log.warn("Result cache is still %d bytes over its budget of %d", total - maxCacheBytes, maxCacheBytes);
        }
    }
}
