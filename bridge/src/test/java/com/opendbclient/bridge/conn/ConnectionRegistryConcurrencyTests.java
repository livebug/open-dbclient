package com.opendbclient.bridge.conn;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverPropertyInfo;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;

/**
 * Concurrency test for {@link ConnectionRegistry#open}.
 *
 * <p>The defect: two concurrent opens of the same connection id both completed the entire connect
 * and both {@code put} into the registry, so the second overwrote the first and its pool - plus the
 * physical connection inside it - was leaked until JVM exit. The fix serialises opens per id, so
 * the second caller arrives after the first has installed the entry and reuses it.
 *
 * <p>Driven through a real {@link DriverLoader} with a fake {@link Driver} registered by class
 * name, because the leak only exists end-to-end: {@code open} has to actually create a pool and
 * connect for the race to happen. The driver counts physical connects, which is the leak detector:
 * with the fix exactly one connect serves all concurrent opens.
 */
public final class ConnectionRegistryConcurrencyTests {

    /** Enough concurrent opens that the slow fake connect would overlap every one of them. */
    private static final int OPENERS = 4;

    private ConnectionRegistryConcurrencyTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("concurrent opens of one id share exactly one pool",
                ConnectionRegistryConcurrencyTests::concurrentOpensShareOnePool);
    }

    private static void concurrentOpensShareOnePool() throws Exception {
        FakeDriver.reset();
        DriverLoader loader = new DriverLoader();
        ConnectionRegistry registry = new ConnectionRegistry(loader);
        loader.register(List.of(), List.of(FakeDriver.class.getName()));

        ConnectionProfileSpec spec = new ConnectionProfileSpec(
                "c",
                FakeDriver.class.getName(),
                "jdbc:fake:db",
                "user",
                "secret",
                Map.of(),
                1,
                10,
                5,
                0L,
                0L);

        CyclicBarrier startTogether = new CyclicBarrier(OPENERS);
        CountDownLatch done = new CountDownLatch(OPENERS);
        List<Throwable> failures = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        for (int i = 0; i < OPENERS; i++) {
            Thread thread = new Thread(() -> {
                try {
                    startTogether.await();
                    registry.open(spec, null);
                } catch (Throwable failure) {
                    synchronized (failures) {
                        failures.add(failure);
                    }
                } finally {
                    done.countDown();
                }
            }, "opener-" + i);
            thread.setDaemon(true);
            threads.add(thread);
            thread.start();
        }
        Assert.that(done.await(30, TimeUnit.SECONDS), "all concurrent opens finished");
        for (Thread thread : threads) {
            thread.join(5_000);
        }

        synchronized (failures) {
            if (!failures.isEmpty()) {
                throw new AssertionError("an open failed: " + failures.get(0), failures.get(0));
            }
        }

        Assert.equal(1, registry.openCount(), "one connection id means one registry entry");
        Assert.equal(1, FakeDriver.connects(), "concurrent opens must share one physical connect");
        Assert.equal(1, registry.require("c", null).stats().total(),
                "the one pool holds exactly one physical connection");

        registry.closeAll();
        Assert.that(FakeDriver.closedConnections() == 1,
                "closing the registry must close the single pooled connection, got "
                        + FakeDriver.closedConnections());
    }

    /**
     * A fake JDBC driver whose {@code connect} is deliberately slow, so unfixed code reliably
     * overlaps several connects instead of getting lucky with scheduling.
     *
     * <p>Registered by class name through {@link DriverLoader} exactly as a user-supplied driver
     * would be; the loader's classloader is the application classloader, which can see this class.
     */
    public static final class FakeDriver implements Driver {

        private static final AtomicInteger CONNECTS = new AtomicInteger();
        private static final AtomicInteger CLOSED = new AtomicInteger();

        /** Sleep inside connect so concurrent opens without serialisation genuinely overlap. */
        private static final long CONNECT_DELAY_MILLIS = 150L;

        static void reset() {
            CONNECTS.set(0);
            CLOSED.set(0);
        }

        static int connects() {
            return CONNECTS.get();
        }

        static int closedConnections() {
            return CLOSED.get();
        }

        @Override
        public Connection connect(String url, Properties info) {
            CONNECTS.incrementAndGet();
            try {
                Thread.sleep(CONNECT_DELAY_MILLIS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            return fakeConnection();
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:fake:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() throws SQLFeatureNotSupportedException {
            throw new SQLFeatureNotSupportedException();
        }

        /**
         * A connection good enough for capability probing: {@code getMetaData()} returns null, so
         * {@code DatabaseCapabilities.read} falls back to {@link DatabaseCapabilities#unknown()}
         * without touching the driver further.
         */
        private static Connection fakeConnection() {
            AtomicBoolean closed = new AtomicBoolean(false);
            InvocationHandler handler = (proxy, method, args) -> {
                if (method.getDeclaringClass() == Object.class) {
                    return switch (method.getName()) {
                        case "toString" -> "fake connection";
                        case "hashCode" -> System.identityHashCode(proxy);
                        case "equals" -> proxy == args[0];
                        default -> null;
                    };
                }
                return switch (method.getName()) {
                    case "getMetaData" -> null;
                    case "isValid" -> Boolean.TRUE;
                    case "isClosed" -> closed.get();
                    case "close" -> {
                        if (closed.compareAndSet(false, true)) {
                            CLOSED.incrementAndGet();
                        }
                        yield null;
                    }
                    case "isReadOnly" -> Boolean.FALSE;
                    default -> defaultValue(method.getReturnType());
                };
            };
            return (Connection) Proxy.newProxyInstance(
                    ConnectionRegistryConcurrencyTests.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    handler);
        }

        private static Object defaultValue(Class<?> type) {
            if (!type.isPrimitive()) {
                return null;
            }
            if (type == boolean.class) {
                return Boolean.FALSE;
            }
            if (type == int.class || type == short.class || type == byte.class) {
                return 0;
            }
            if (type == long.class) {
                return 0L;
            }
            if (type == char.class) {
                return (char) 0;
            }
            if (type == float.class) {
                return 0f;
            }
            if (type == double.class) {
                return 0d;
            }
            return null;
        }
    }
}
