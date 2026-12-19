package com.opendbclient.bridge.export;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import com.opendbclient.bridge.Assert;
import com.opendbclient.bridge.TestRunner;
import com.opendbclient.bridge.result.ResultColumn;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Tests for the xlsx writer's hard limits.
 *
 * <p>Excel does not degrade gracefully: a cell over 32,767 characters or a sheet wider than 16,384
 * columns makes the workbook unopenable and offers a repair dialog. Both limits are therefore
 * enforced by the writer, and these tests read the produced archive to prove what was written.
 */
public final class XlsxExportTests {

    private XlsxExportTests() {
    }

    public static void register(TestRunner runner) {
        runner.test("an oversized cell is cut below Excel's cell limit", XlsxExportTests::cellTextIsCut);
        runner.test("a cell within the limit is untouched", XlsxExportTests::shortCellTextIsUntouched);
        runner.test("a sheet wider than 16,384 columns is refused", XlsxExportTests::tooManyColumnsAreRefused);
        runner.test("binary is written as Base64 text", XlsxExportTests::binaryIsBase64);
        runner.test("a decimal string in a numeric column becomes a numeric cell",
                XlsxExportTests::decimalStringBecomesNumber);
        runner.test("a date string becomes a serial date cell with a date style",
                XlsxExportTests::dateStringBecomesDateCell);
        runner.test("a timestamp becomes a serial date-time cell",
                XlsxExportTests::timestampStringBecomesDateTimeCell);
        runner.test("unparseable text in a numeric column stays text",
                XlsxExportTests::nonNumericTextStaysText);
    }

    // ------------------------------------------------------------------
    // tests
    // ------------------------------------------------------------------

    private static void cellTextIsCut() {
        String text = "a".repeat(XlsxExport.EXCEL_MAX_CELL_TEXT + 1_000);
        String cut = XlsxExport.truncateCellText(text);

        Assert.that(cut.length() <= XlsxExport.EXCEL_MAX_CELL_TEXT, "the cell stays within Excel's limit");
        Assert.that(cut.endsWith("more characters omitted]"), "the omission is marked");
        Assert.that(cut.startsWith("a".repeat(100)), "the surviving prefix is the start of the value");
    }

    private static void shortCellTextIsUntouched() {
        String text = "a".repeat(XlsxExport.EXCEL_MAX_CELL_TEXT);
        Assert.equal(text, XlsxExport.truncateCellText(text), "a cell exactly at the limit is not cut");
    }

    private static void tooManyColumnsAreRefused() throws IOException {
        Path file = Files.createTempFile("xlsx-export-test-", ".xlsx");
        try (XlsxExport exporter = new XlsxExport(file, 1_048_576, true, false)) {
            try {
                exporter.begin(Collections.nCopies(XlsxExport.EXCEL_MAX_COLUMNS + 1, column()));
                exporter.end();
                Assert.fail("a sheet beyond Excel's column limit must be refused");
            } catch (RpcException failure) {
                Assert.equal(Protocol.ERROR_INVALID_PARAMS, failure.code(), "reported as bad parameters");
                Assert.that(failure.getMessage().contains("16384"), "the message names the limit: "
                        + failure.getMessage());
            }
        } finally {
            Files.deleteIfExists(file);
        }
    }

    private static void binaryIsBase64() throws IOException {
        Path file = Files.createTempFile("xlsx-export-test-", ".xlsx");
        try {
            try (XlsxExport exporter = new XlsxExport(file, 1_048_576, true, false)) {
                exporter.begin(List.of(column()));
                exporter.row(new ArrayList<>(List.of((Object) new byte[] {1, 2, 3})));
                exporter.end();
            }

            String sheet = readZipEntry(file, "xl/worksheets/sheet1.xml");
            Assert.that(sheet.contains("AQID"), "the bytes are Base64 text in the cell: " + sheet);
        } finally {
            Files.deleteIfExists(file);
        }
    }

    private static void decimalStringBecomesNumber() throws IOException {
        String sheet = writeSingle(column(Types.DECIMAL), "123.45");
        Assert.that(sheet.contains("<c r=\"A1\"><v>123.45</v></c>"),
                "a decimal is a numeric cell, not inline text: " + sheet);
        Assert.that(!sheet.contains("inlineStr"), "nothing forced the decimal into a text cell: " + sheet);
    }

    private static void dateStringBecomesDateCell() throws IOException {
        String sheet = writeSingle(column(Types.DATE), "2024-01-02");
        Assert.that(sheet.contains("<c r=\"A1\" s=\"1\"><v>45293</v></c>"),
                "a DATE is an Excel serial with the date style: " + sheet);
    }

    private static void timestampStringBecomesDateTimeCell() throws IOException {
        String sheet = writeSingle(column(Types.TIMESTAMP), "2024-01-02 12:00:00");
        Assert.that(sheet.contains("<c r=\"A1\" s=\"2\"><v>45293.5</v></c>"),
                "a TIMESTAMP is a serial with the date-time style: " + sheet);
    }

    private static void nonNumericTextStaysText() throws IOException {
        String sheet = writeSingle(column(Types.DECIMAL), "n/a");
        Assert.that(sheet.contains("t=\"inlineStr\""), "text that is not numeric stays text: " + sheet);
    }

    private static String writeSingle(ResultColumn column, Object value) throws IOException {
        Path file = Files.createTempFile("xlsx-typed-test-", ".xlsx");
        try {
            try (XlsxExport exporter = new XlsxExport(file, 1_048_576, false, false)) {
                exporter.begin(List.of(column));
                exporter.row(new ArrayList<>(List.of(value)));
                exporter.end();
            }
            String sheet = readZipEntry(file, "xl/worksheets/sheet1.xml");
            String styles = readZipEntry(file, "xl/styles.xml");
            Assert.that(styles.contains("numFmtId=\"164\""), "the date style is declared: " + styles);
            return sheet;
        } finally {
            Files.deleteIfExists(file);
        }
    }

    // ------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------

    private static String readZipEntry(Path archive, String name) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            ZipEntry entry = zip.getEntry(name);
            Assert.notNull(entry, "the workbook contains " + name);
            try (InputStream in = zip.getInputStream(entry)) {
                return new String(in.readAllBytes(), StandardCharsets.UTF_8);
            }
        }
    }

    private static ResultColumn column() {
        return column(Types.VARCHAR);
    }

    private static ResultColumn column(int jdbcType) {
        return new ResultColumn(
                "c1", "c1", null, null, null, null, "type", jdbcType, 0, 0, true, "type");
    }
}
