package com.opendbclient.bridge.result;

import java.io.IOException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Tests for the spilled result file.
 *
 * <p>Three properties are covered here, each of which is invisible until the day it matters: a row
 * must come back exactly as it was appended (including bytes and long text), two concurrent page reads
 * must not see each other's position, and a store must not delete its file under an active reader.
 */
public final class QueryResultStoreTests {

    private QueryResultStoreTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("bytes and long text survive a store round trip", QueryResultStoreTests::roundTripIsLossless);
        runner.test("concurrent readers at different offsets see their own rows", QueryResultStoreTests::concurrentReadsDoNotInterfere);
        runner.test("a fetch from a closed store says the result is gone", QueryResultStoreTests::fetchFromClosedStoreFails);
        runner.test("a close is deferred until the last unpin", QueryResultStoreTests::closeIsDeferredWhilePinned);
        runner.test("eviction skips a pinned result", QueryResultStoreTests::evictionSkipsPinned);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void roundTripIsLossless() throws IOException {
        String longText = "x".repeat(ValueConverter.MAX_TEXT_LENGTH + 1_000);
        byte[] binary = {0, 1, -1, 127, -128, 42};
        List<Object> row = new ArrayList<>();
        row.add(binary);
        row.add(longText);
        row.add(7L);

        try (QueryResultStore store = new QueryResultStore("q-lossless", columns())) {
            store.appendRow(row);
            QueryResultStore.Page page = store.fetch(0, 10);

            Assert.equal(1, page.rows().size(), "one row comes back");
            List<Object> loaded = page.rows().get(0);
            Assert.that(loaded.get(0) instanceof byte[], "binary is decoded back to a byte array");
            Assert.that(Arrays.equals(binary, (byte[]) loaded.get(0)), "the bytes are identical");
            Assert.equal(longText, loaded.get(1), "the long text is identical, not truncated");
            Assert.equal(7L, loaded.get(2), "a number keeps its type");
        }
    }

    private static void concurrentReadsDoNotInterfere() throws Exception {
        int rowCount = 400;
        try (QueryResultStore store = new QueryResultStore("q-concurrent", columns())) {
            for (int i = 0; i < rowCount; i++) {
                store.appendRow(List.of((long) i, "row-" + i));
            }

            // Both readers target a different checkpoint region and loop enough times for a shared
            // channel position to be caught: one reader's position() call would otherwise move the
            // other into the middle of a row, producing wrong values or a parse error.
            CountDownLatch start = new CountDownLatch(1);
            AtomicReference<Throwable> failure = new AtomicReference<>();
            Runnable first = reader(store, 0, 100, rowCount, start, failure);
            Runnable second = reader(store, 300, 100, rowCount, start, failure);

            Thread a = new Thread(first, "reader-a");
            Thread b = new Thread(second, "reader-b");
            a.start();
            b.start();
            start.countDown();
            a.join(TimeUnit.SECONDS.toMillis(30));
            b.join(TimeUnit.SECONDS.toMillis(30));

            Assert.that(!a.isAlive() && !b.isAlive(), "both readers finished");
            if (failure.get() != null) {
                throw new AssertionError("a concurrent reader failed: " + failure.get(), failure.get());
            }
            Assert.equal((long) rowCount, store.rowCount(), "the store still holds every row");
        }
    }

    private static Runnable reader(
            QueryResultStore store,
            int offset,
            int limit,
            int rowCount,
            CountDownLatch start,
            AtomicReference<Throwable> failure) {
        return () -> {
            try {
                start.await(10, TimeUnit.SECONDS);
                for (int iteration = 0; iteration < 200; iteration++) {
                    QueryResultStore.Page page = store.fetch(offset, limit);
                    Assert.equal(limit, page.rows().size(), "a full page at offset " + offset);
                    for (int i = 0; i < page.rows().size(); i++) {
                        long expected = offset + i;
                        Assert.equal(expected, page.rows().get(i).get(0),
                                "a row belongs to the offset it was asked for");
                        Assert.equal("row-" + expected, page.rows().get(i).get(1),
                                "and carries its own text");
                    }
                }
                Assert.equal((long) rowCount, store.rowCount(), "the store still holds every row");
            } catch (Throwable problem) {
                failure.compareAndSet(null, problem);
            }
        };
    }

    private static void fetchFromClosedStoreFails() throws IOException {
        QueryResultStore store = new QueryResultStore("q-closed", columns());
        store.appendRow(List.of(1L));
        store.close();

        try {
            store.fetch(0, 10);
            Assert.fail("fetching a closed store must fail");
        } catch (RpcException failure) {
            Assert.equal(Protocol.ERROR_QUERY_NOT_FOUND, failure.code(), "the result is reported as gone");
        }
    }

    private static void closeIsDeferredWhilePinned() throws IOException {
        QueryResultStore store = new QueryResultStore("q-pinned", columns());
        store.appendRow(List.of(1L));

        store.pin();
        Assert.that(store.isPinned(), "the store is pinned");
        store.close();
        Assert.that(!store.isClosed(), "the close waits for the reader");

        QueryResultStore.Page page = store.fetch(0, 10);
        Assert.equal(1, page.rows().size(), "the reader can still read after the close request");

        store.unpin();
        Assert.that(!store.isPinned(), "no reader remains");
        Assert.that(store.isClosed(), "the last unpin performs the close that was requested");

        Assert.throwsError(RpcException.class, () -> store.pin(), "pinning a closed store is a caller bug");
    }

    private static void evictionSkipsPinned() throws IOException {
        try (QueryRegistry registry = new QueryRegistry()) {
            QueryResultStore pinned = new QueryResultStore("pinned", columns());
            QueryResultStore evictable = new QueryResultStore("evictable", columns());
            pinned.appendRow(List.of(1L));
            evictable.appendRow(List.of(2L));
            registry.store("pinned", "conn", pinned);
            registry.store("evictable", "conn", evictable);

            pinned.pin();
            try {
                // A budget that forces eviction: the only candidate would be the unpinned store.
                registry.setMaxCacheBytes(1);
            } finally {
                pinned.unpin();
            }

            Assert.that(!pinned.isClosed(), "the pinned result survives eviction");
            Assert.that(evictable.isClosed(), "the unpinned result is evicted");
            Assert.equal(pinned, registry.require("pinned"), "and is still registered");
            Assert.throwsError(RpcException.class, () -> registry.require("evictable"),
                    "the evicted result is no longer available");
        }
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static List<ResultColumn> columns() {
        return List.of(new ResultColumn(
                "c1", "c1", null, null, null, null, "VARCHAR", Types.VARCHAR, 0, 0, true, "varchar"));
    }
}
