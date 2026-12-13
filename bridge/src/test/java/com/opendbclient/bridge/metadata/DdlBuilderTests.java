package com.opendbclient.bridge.metadata;

import java.util.List;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;

/**
 * Tests for the index statements DDL generation appends.
 *
 * <p>These drive {@link DdlBuilder#indexStatements} directly rather than a full {@code createTable}:
 * the interesting rules are about metadata that no database is needed to fabricate, and a fake
 * {@code Connection} would obscure which rule is under test rather than prove it.
 */
public final class DdlBuilderTests {

    private DdlBuilderTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("the primary key's own index is not generated again", DdlBuilderTests::primaryKeyIndexIsSkipped);
        runner.test("a composite primary key index is skipped regardless of column order", DdlBuilderTests::compositePrimaryKeyIndexIsSkipped);
        runner.test("a non-unique index over the primary key columns is kept", DdlBuilderTests::nonUniqueIndexOverKeyIsKept);
        runner.test("other unique indexes are kept", DdlBuilderTests::otherUniqueIndexIsKept);
        runner.test("a descending index column is written as DESC", DdlBuilderTests::descendingColumnIsWritten);
        runner.test("an ascending or unknown direction is not written", DdlBuilderTests::ascendingIsImplicit);
        runner.test("index names and identifiers are quoted with the driver's character", DdlBuilderTests::identifiersAreQuoted);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void primaryKeyIndexIsSkipped() {
        List<String> statements = DdlBuilder.indexStatements(
                List.of(index("users_pkey", true, 1, "id", "A")),
                List.of("id"),
                "public",
                "users",
                "\"");

        Assert.equal(0, statements.size(), "the primary key has already produced the constraint");
    }

    private static void compositePrimaryKeyIndexIsSkipped() {
        List<String> statements = DdlBuilder.indexStatements(
                // Reported in descending order on purpose: the match is on the column set, because a
                // driver may reorder it and because the name is not reliable either.
                List.of(
                        index("orders_pkey", true, 2, "line", "A"),
                        index("orders_pkey", true, 1, "order_id", "A")),
                List.of("order_id", "line"),
                null,
                "orders",
                "");

        Assert.equal(0, statements.size(), "a two-column primary key is recognised by its column set");
    }

    private static void nonUniqueIndexOverKeyIsKept() {
        // The rule only drops a *unique* index identical to the key: a plain index over the same
        // columns is a different object and legitimate.
        List<String> statements = DdlBuilder.indexStatements(
                List.of(index("users_id_idx", false, 1, "id", "A")),
                List.of("id"),
                null,
                "users",
                "");

        Assert.equal(1, statements.size(), "a non-unique index is not the primary key");
        Assert.equal("CREATE INDEX users_id_idx ON users (id);", statements.get(0), "rendered as an index");
    }

    private static void otherUniqueIndexIsKept() {
        List<String> statements = DdlBuilder.indexStatements(
                List.of(index("users_email_key", true, 1, "email", "A")),
                List.of("id"),
                "public",
                "users",
                "\"");

        Assert.equal(1, statements.size(), "a unique index over another column survives");
        Assert.equal("CREATE UNIQUE INDEX \"users_email_key\" ON \"public\".\"users\" (\"email\");",
                statements.get(0), "rendered with its name, table and column");
    }

    private static void descendingColumnIsWritten() {
        List<String> statements = DdlBuilder.indexStatements(
                List.of(index("events_created_idx", false, 1, "created_at", "D")),
                List.of(),
                null,
                "events",
                "");

        Assert.equal("CREATE INDEX events_created_idx ON events (created_at DESC);",
                statements.get(0), "a descending index keeps its direction");
    }

    private static void ascendingIsImplicit() {
        for (String direction : new String[] {"A", "a", "", null}) {
            List<String> statements = DdlBuilder.indexStatements(
                    List.of(index("events_created_idx", false, 1, "created_at", direction)),
                    List.of(),
                    null,
                    "events",
                    "");
            Assert.equal("CREATE INDEX events_created_idx ON events (created_at);",
                    statements.get(0), "direction '" + direction + "' adds nothing");
        }
    }

    private static void identifiersAreQuoted() {
        List<String> statements = DdlBuilder.indexStatements(
                List.of(
                        index("odd\"name", false, 1, "a\"b", "A"),
                        index("odd\"name", false, 2, "plain", "D")),
                List.of(),
                "my schema",
                "my table",
                "\"");

        Assert.equal(
                "CREATE INDEX \"odd\"\"name\" ON \"my schema\".\"my table\" (\"a\"\"b\", \"plain\" DESC);",
                statements.get(0), "embedded quotes are doubled");
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static IndexInfo index(String name, boolean unique, int ordinal, String column, String direction) {
        return new IndexInfo(name, unique, java.sql.DatabaseMetaData.tableIndexOther, ordinal, column, direction, -1L);
    }
}
