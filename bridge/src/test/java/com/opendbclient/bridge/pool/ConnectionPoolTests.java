package com.opendbclient.bridge.pool;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.concurrent.atomic.AtomicInteger;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;

/**
 * Tests for slot bookkeeping in {@link ConnectionPool}.
 *
 * <p>The defect these cover: {@code borrow} reserved a slot before calling the factory but only
 * released it for {@code SQLException}/{@code RuntimeException}. A factory that throws an
 * {@link Error} - the realistic case being a driver whose static initialiser fails with
 * {@code NoClassDefFoundError} - left {@code total} incremented forever. With {@code maxSize 1}
 * every later borrow then waited out its timeout on a slot no connection would ever occupy, which
 * made the connection look hung rather than broken.
 */
public final class ConnectionPoolTests {

    private ConnectionPoolTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("a factory AssertionError releases the reserved pool slot", ConnectionPoolTests::assertionErrorReleasesSlot);
        runner.test("a factory NoClassDefFoundError releases the reserved pool slot", ConnectionPoolTests::linkageErrorReleasesSlot);
    }

    private static void assertionErrorReleasesSlot() throws Exception {
        assertSlotReleasedBy(new AssertionError("broken driver factory"));
    }

    private static void linkageErrorReleasesSlot() throws Exception {
        assertSlotReleasedBy(new NoClassDefFoundError("com/example/BrokenDriver"));
    }

    /**
     * Drives one failing borrow and then a successful one.
     *
     * <p>The second borrow is the real assertion: it only succeeds if the first failure restored
     * {@code total} to zero, because the pool has a single slot and would otherwise block until the
     * timeout.
     */
    private static void assertSlotReleasedBy(Error failure) throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        Connection successful = fakeConnection();
        ConnectionPool pool = new ConnectionPool("p", () -> {
            if (attempts.incrementAndGet() == 1) {
                // Error is unchecked, so it can be thrown from the factory without declaration.
                throw failure;
            }
            return successful;
        }, 1, 1, 0L, 0L);

        try {
            Assert.throwsError(failure.getClass(), () -> {
                try {
                    pool.borrow(500);
                } catch (SQLException unexpected) {
                    throw new AssertionError("the factory failure must not be wrapped in SQLException", unexpected);
                }
            }, "borrow must rethrow the factory Error untouched");

            Assert.equal(0, pool.stats().total(), "a failed create must give its reserved slot back");
            Assert.equal(1L, pool.stats().connectFailures(), "the failed create is counted");

            Connection borrowed = pool.borrow(500);
            Assert.equal(successful, borrowed, "the next borrow can still create a connection");
            Assert.equal(1, pool.stats().total(), "one slot is now occupied by the live connection");
            Assert.equal(1, pool.stats().active(), "the connection is checked out");

            pool.release(borrowed);
            Assert.equal(0, pool.stats().active(), "release returns it to the idle queue");
        } finally {
            pool.close();
        }
    }

    /**
     * A minimal {@link Connection} stub.
     *
     * <p>A {@link Proxy} is enough because the pool only calls {@code isValid}/{@code close} on a
     * connection; implementing all of {@code Connection}'s methods by hand would add noise without
     * adding coverage. Primitive-returning methods get their zero value so an unexpected call fails
     * loudly later rather than throwing from the proxy.
     */
    private static Connection fakeConnection() {
        InvocationHandler handler = (proxy, method, args) -> {
            if (method.getDeclaringClass() == Object.class) {
                return switch (method.getName()) {
                    case "toString" -> "fake pooled connection";
                    case "hashCode" -> System.identityHashCode(proxy);
                    case "equals" -> proxy == args[0];
                    default -> null;
                };
            }
            if (method.getName().equals("isValid")) {
                return Boolean.TRUE;
            }
            if (method.getName().equals("isClosed")) {
                return Boolean.FALSE;
            }
            return defaultValue(method.getReturnType());
        };
        return (Connection) Proxy.newProxyInstance(
                ConnectionPoolTests.class.getClassLoader(),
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
