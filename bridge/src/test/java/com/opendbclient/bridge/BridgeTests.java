package com.opendbclient.bridge;

import com.opendbclient.bridge.conn.ConnectionCloseAuthorizationTests;
import com.opendbclient.bridge.conn.ConnectionDisconnectCleanupTests;
import com.opendbclient.bridge.conn.ConnectionRegistryConcurrencyTests;
import com.opendbclient.bridge.conn.ConnectionRegistryOwnershipTests;
import com.opendbclient.bridge.conn.TransactionRegistryTests;
import com.opendbclient.bridge.export.CsvExportTests;
import com.opendbclient.bridge.export.JsonExportTests;
import com.opendbclient.bridge.export.SqlInsertExportTests;
import com.opendbclient.bridge.export.XlsxExportTests;
import com.opendbclient.bridge.handler.ExportPathTests;
import com.opendbclient.bridge.health.MetadataMetricsTests;
import com.opendbclient.bridge.json.JsonTests;
import com.opendbclient.bridge.metadata.DdlBuilderTests;
import com.opendbclient.bridge.metadata.DdlOptionsTests;
import com.opendbclient.bridge.pool.ConnectionPoolTests;
import com.opendbclient.bridge.result.CommentCacheTests;
import com.opendbclient.bridge.result.QueryRegistryTests;
import com.opendbclient.bridge.result.QueryResultStoreTests;
import com.opendbclient.bridge.result.ValueConverterTests;
import com.opendbclient.bridge.rpc.FrameReaderTests;
import com.opendbclient.bridge.rpc.ProtocolTests;
import com.opendbclient.bridge.rpc.QueryTenantIsolationTests;
import com.opendbclient.bridge.rpc.RpcServerLifecycleTests;

/** Entry point for `node scripts/build-bridge.mjs --test`. */
public final class BridgeTests {

    private BridgeTests() {
    }

    public static void main(String[] args) {
        TestRunner runner = new TestRunner();
        System.out.println("JSON");
        JsonTests.register(runner);
        System.out.println("RPC protocol");
        ProtocolTests.register(runner);
        System.out.println("RPC framing");
        FrameReaderTests.register(runner);
        System.out.println("DDL options");
        DdlOptionsTests.register(runner);
        System.out.println("DDL indexes");
        DdlBuilderTests.register(runner);
        System.out.println("CSV export");
        CsvExportTests.register(runner);
        System.out.println("JSON export");
        JsonExportTests.register(runner);
        System.out.println("SQL INSERT export");
        SqlInsertExportTests.register(runner);
        System.out.println("XLSX export");
        XlsxExportTests.register(runner);
        System.out.println("Export target sandbox");
        ExportPathTests.register(runner);
        System.out.println("Query registry");
        QueryRegistryTests.register(runner);
        System.out.println("Result values");
        ValueConverterTests.register(runner);
        System.out.println("Result store");
        QueryResultStoreTests.register(runner);
        System.out.println("Column comment cache");
        CommentCacheTests.register(runner);
        System.out.println("Metadata metrics");
        MetadataMetricsTests.register(runner);
        System.out.println("Transactions");
        TransactionRegistryTests.register(runner);
        System.out.println("Connection ownership");
        ConnectionRegistryOwnershipTests.register(runner);
        System.out.println("Query tenant isolation");
        QueryTenantIsolationTests.register(runner);
        System.out.println("Connection open concurrency");
        ConnectionRegistryConcurrencyTests.register(runner);
        System.out.println("Connection close authorisation");
        ConnectionCloseAuthorizationTests.register(runner);
        System.out.println("Client disconnect cleanup");
        ConnectionDisconnectCleanupTests.register(runner);
        System.out.println("RPC server lifecycle");
        RpcServerLifecycleTests.register(runner);
        System.out.println("Connection pool");
        ConnectionPoolTests.register(runner);

        System.out.println();
        System.exit(runner.runAll());
    }
}
