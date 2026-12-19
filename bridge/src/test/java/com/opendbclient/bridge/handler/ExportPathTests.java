package com.opendbclient.bridge.handler;

import java.nio.file.Files;
import java.nio.file.Path;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/** Tests for the optional {@code --export-root} sandbox. */
public final class ExportPathTests {

    private ExportPathTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("an export under the configured root is allowed", ExportPathTests::insideRootAllowed);
        runner.test("an export outside the configured root is refused", ExportPathTests::outsideRootRefused);
        runner.test("a parent traversal out of the root is refused", ExportPathTests::traversalRefused);
        runner.test("without a root any target is allowed", ExportPathTests::withoutRootAllowed);
    }

    private static void insideRootAllowed() throws Exception {
        Path root = Files.createTempDirectory("export-root-");
        Path nested = Files.createDirectory(root.resolve("nested"));
        try {
            Path target = nested.resolve("result.csv").toAbsolutePath().normalize();
            Assert.equal(target, ExportHandlers.resolveTarget(root, target.toString()),
                    "a target under the root resolves to itself");
        } finally {
            Files.deleteIfExists(nested);
            Files.deleteIfExists(root);
        }
    }

    private static void outsideRootRefused() throws Exception {
        Path root = Files.createTempDirectory("export-root-");
        try {
            String outside = root.resolveSibling("outside-result.csv").toString();
            RpcException failure = failureOf(() -> ExportHandlers.resolveTarget(root, outside));
            Assert.equal(Protocol.ERROR_FORBIDDEN, failure.code(), "a target beside the root is refused");
        } finally {
            Files.deleteIfExists(root);
        }
    }

    private static void traversalRefused() throws Exception {
        Path root = Files.createTempDirectory("export-root-");
        try {
            // normalize() collapses the ..; this climbs out of the root to a sibling file.
            Path target = root.resolve("nested").resolve("../../escape.csv");
            RpcException failure = failureOf(() -> ExportHandlers.resolveTarget(root, target.toString()));
            Assert.equal(Protocol.ERROR_FORBIDDEN, failure.code(), ".. cannot escape the root");
        } finally {
            Files.deleteIfExists(root);
        }
    }

    private static void withoutRootAllowed() {
        Path target = ExportHandlers.resolveTarget(null, "relative-result.csv");
        Assert.that(target.isAbsolute(), "the returned target is absolute");
    }

    private static RpcException failureOf(Runnable body) {
        try {
            body.run();
        } catch (RpcException failure) {
            return failure;
        }
        throw new AssertionError("expected an RpcException");
    }
}
