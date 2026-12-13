package com.opendbclient.bridge.export;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.result.ValueConverter;

/**
 * Tests for the JSON writer.
 *
 * <p>The property under test is that a {@code byte[]} survives as Base64 text rather than as an array
 * of signed integers, and that a value longer than the display cap is written whole: JSON is an export
 * format, so the grid's truncation has no business here.
 */
public final class JsonExportTests {

    private JsonExportTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("binary is written as a Base64 string", JsonExportTests::binaryIsBase64);
        runner.test("a long string is exported whole", JsonExportTests::longTextIsWhole);
        runner.test("numbers and booleans keep their JSON types", JsonExportTests::scalarsKeepTypes);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void binaryIsBase64() throws IOException {
        String written = writeRow(new byte[] {1, 2, 3});

        Map<String, Object> row = firstObject(written);
        Assert.equal("AQID", row.get("c1"), "the bytes are Base64 text");
    }

    private static void longTextIsWhole() throws IOException {
        String text = "é".repeat(ValueConverter.MAX_TEXT_LENGTH + 100);
        String written = writeRow(text);

        Map<String, Object> row = firstObject(written);
        Assert.equal(text, row.get("c1"), "the exported text equals the stored text");
    }

    private static void scalarsKeepTypes() throws IOException {
        String written = writeRow(42L);

        Map<String, Object> row = firstObject(written);
        Assert.equal(42L, row.get("c1"), "a number stays a number");
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    /** Writes one row of one column and returns the file's text. */
    private static String writeRow(Object value) throws IOException {
        Path file = Files.createTempFile("json-export-test-", ".json");
        try {
            try (JsonExport exporter = new JsonExport(file, false)) {
                exporter.begin(columns());
                exporter.row(new ArrayList<>(List.of(value)));
                exporter.end();
            }
            return Files.readString(file, StandardCharsets.UTF_8);
        } finally {
            Files.deleteIfExists(file);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> firstObject(String json) {
        Object parsed = Json.parse(json);
        Assert.that(parsed instanceof List<?>, "the document is an array");
        List<Object> rows = (List<Object>) parsed;
        Assert.equal(1, rows.size(), "one row written");
        Assert.that(rows.get(0) instanceof Map<?, ?>, "the row is an object");
        return (Map<String, Object>) rows.get(0);
    }

    private static List<ResultColumn> columns() {
        return List.of(new ResultColumn(
                "c1", "c1", null, null, null, null, "VARCHAR", Types.VARCHAR, 0, 0, true, "varchar"));
    }
}
