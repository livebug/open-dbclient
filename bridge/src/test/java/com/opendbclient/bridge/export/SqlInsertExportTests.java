package com.opendbclient.bridge.export;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.result.ResultColumn;

/**
 * Tests for INSERT statement generation.
 *
 * <p>Two properties are worth driving a real file for: identifiers are quoted with the character the
 * driver reported (otherwise a reserved word produces a script that fails), and binary becomes a
 * native hex literal (the one format that must not use the export-wide Base64 convention).
 */
public final class SqlInsertExportTests {

    private SqlInsertExportTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("identifiers are quoted with the driver's character", SqlInsertExportTests::identifiersAreQuoted);
        runner.test("a qualified table name is quoted part by part", SqlInsertExportTests::qualifiedTableIsQuoted);
        runner.test("binary becomes a lowercase hex literal", SqlInsertExportTests::binaryIsHexLiteral);
        runner.test("without a quote the names are written verbatim", SqlInsertExportTests::noQuoteKeepsNamesVerbatim);
        runner.test("an already-quoted table name is not quoted twice", SqlInsertExportTests::preQuotedTableIsNotDoubled);
        runner.test("a numeric-looking string stays bare in a numeric column", SqlInsertExportTests::numericStringStaysBare);
        runner.test("rows stream into batches without retaining the whole batch",
                SqlInsertExportTests::rowsStreamIntoBatches);
        runner.test("backslash escapes are doubled when the dialect requires it",
                SqlInsertExportTests::backslashEscapesWhenRequested);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void identifiersAreQuoted() throws IOException {
        List<ResultColumn> columns = List.of(
                column("id", "id", Types.INTEGER),
                column("order", "order", Types.VARCHAR));
        String written = write("t", columns, List.of(1L, "x"), "\"");

        Assert.that(written.contains("INSERT INTO \"t\" (\"id\", \"order\") VALUES\n(1, 'x');"),
                "quoted identifiers and values: " + written);
    }

    private static void qualifiedTableIsQuoted() throws IOException {
        String written = write("public.orders", List.of(column("id", "id", Types.INTEGER)), List.of(1L), "\"");
        Assert.that(written.contains("INSERT INTO \"public\".\"orders\""), "each part quoted: " + written);
    }

    private static void binaryIsHexLiteral() throws IOException {
        String written = write("t", List.of(column("payload", "payload", Types.VARBINARY)),
                List.of(new byte[] {0, 1, -1, 127}), "");
        Assert.that(written.contains("VALUES\n(X'0001ff7f');"), "lowercase hex binary literal: " + written);
    }

    private static void noQuoteKeepsNamesVerbatim() throws IOException {
        // Historical behaviour: the caller may have pre-quoted a name, so an absent quote means "write
        // exactly what I gave you".
        String written = write("\"public\".\"orders\"", List.of(column("id", "id", Types.INTEGER)),
                List.of(1L), "");
        Assert.that(written.contains("INSERT INTO \"public\".\"orders\" (id) VALUES\n(1);"),
                "the table name is not touched: " + written);
    }

    private static void preQuotedTableIsNotDoubled() throws IOException {
        // The extension pre-quotes the table name because the same string is used in the SELECT it
        // exports from. Quoting it again would produce """public""".""orders""" and target the wrong
        // table, so a part that already carries the quote is left alone.
        String written = write("\"public\".\"orders\"", List.of(column("id", "id", Types.INTEGER)),
                List.of(1L), "\"");
        Assert.that(written.contains("INSERT INTO \"public\".\"orders\" (\"id\") VALUES\n(1);"),
                "the pre-quoted name is not quoted again: " + written);
    }

    private static void numericStringStaysBare() throws IOException {
        // A BIGINT beyond 2^53 is stored as text on purpose; quoting it would turn a number into a
        // string in the destination database.
        List<ResultColumn> columns = List.of(column("amount", "amount", Types.DECIMAL));
        String written = write("t", columns, List.of("123.4500"), "");
        Assert.that(written.contains("VALUES\n(123.4500);"), "a numeric string is not quoted: " + written);
    }

    private static void rowsStreamIntoBatches() throws IOException {
        List<ResultColumn> columns = List.of(column("id", "id", Types.INTEGER));
        String written = writeRows("t", columns,
                List.of(List.of(1L), List.of(2L), List.of(3L)), "", 2, false);

        Assert.that(written.contains("VALUES\n(1),\n(2);\nINSERT INTO t (id) VALUES\n(3);\n"),
                "rows are written in statement batches in order: " + written);
    }

    private static void backslashEscapesWhenRequested() throws IOException {
        List<ResultColumn> columns = List.of(column("path", "path", Types.VARCHAR));
        String plain = writeRows("t", columns, List.of(List.of("C:\\temp\\new")), "\"", 100, false);
        Assert.that(plain.contains("VALUES\n('C:\\temp\\new');"),
                "standard SQL keeps a backslash as an ordinary character: " + plain);

        String mysql = writeRows("t", columns, List.of(List.of("C:\\temp\\new")), "\"", 100, true);
        Assert.that(mysql.contains("VALUES\n('C:\\\\temp\\\\new');"),
                "MySQL-style escaping doubles the backslashes: " + mysql);
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static String write(
            String tableName,
            List<ResultColumn> columns,
            List<Object> values,
            String quote) throws IOException {
        return writeRows(tableName, columns, List.of(values), quote, 100, false);
    }

    private static String writeRows(
            String tableName,
            List<ResultColumn> columns,
            List<? extends List<?>> rows,
            String quote,
            int rowsPerStatement,
            boolean backslashEscapes) throws IOException {
        Path file = Files.createTempFile("sql-insert-test-", ".sql");
        try {
            try (SqlInsertExport exporter = new SqlInsertExport(
                    file, tableName, rowsPerStatement, ";", quote, backslashEscapes)) {
                exporter.begin(columns);
                for (List<?> row : rows) {
                    exporter.row(new ArrayList<>(row));
                }
                exporter.end();
            }
            return Files.readString(file, StandardCharsets.UTF_8);
        } finally {
            Files.deleteIfExists(file);
        }
    }

    private static ResultColumn column(String name, String label, int jdbcType) {
        return new ResultColumn(
                name, label, null, null, null, null,
                jdbcType == Types.INTEGER ? "INTEGER" : "VARCHAR", jdbcType, 0, 0, true, "type");
    }
}
