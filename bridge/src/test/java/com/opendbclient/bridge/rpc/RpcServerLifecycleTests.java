package com.opendbclient.bridge.rpc;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.json.Json;

/**
 * Tests of the per-connection lifecycle: work a request attributes to its connection is visible to
 * the close hooks when that connection stops.
 */
public final class RpcServerLifecycleTests {

    private RpcServerLifecycleTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("a close hook sees the connections a request tracked",
                RpcServerLifecycleTests::tracksAndRunsHooksOnClose);
    }

    private static void tracksAndRunsHooksOnClose() {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        RpcServer server = new RpcServer(
                new BufferedReader(new StringReader(
                        "{\"id\":\"1\",\"method\":\"test.track\",\"params\":{}}\n")),
                new PrintStream(output, true, StandardCharsets.UTF_8),
                () -> { }, new ServerMetrics(), null, null);
        server.register("test.track", (params, ctx) -> {
            ctx.trackConnection("c1");
            return Json.obj("tracked", Boolean.TRUE);
        });
        AtomicReference<Set<String>> seenAtClose = new AtomicReference<>();
        server.addCloseHook(() -> seenAtClose.set(server.ownedConnections()));

        server.serve();

        Assert.notNull(seenAtClose.get(), "the close hook ran when the stream ended");
        Assert.that(seenAtClose.get().contains("c1"),
                "the close hook saw the connection the request tracked: " + seenAtClose.get());
    }
}
