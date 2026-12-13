package com.opendbclient.bridge.metadata;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import com.opendbclient.bridge.conn.MetadataSupport;
import com.opendbclient.bridge.json.Json;
import com.opendbclient.bridge.log.Log;
import com.opendbclient.bridge.rpc.Protocol;
import com.opendbclient.bridge.rpc.RpcException;

/**
 * Assembles {@code CREATE TABLE} statements from JDBC metadata.
 *
 * <p>Databases advertise their DDL in mutually incompatible ways: MySQL has {@code SHOW CREATE
 * TABLE}, PostgreSQL has {@code pg_get_tabledef}, Oracle has {@code DBMS_METADATA}. Supporting any
 * of them would mean writing dialect code, and supporting all of them would mean writing a lot.
 *
 * <p>Instead the statement is reconstructed from the metadata the driver already exposes - columns,
 * primary keys, foreign keys - and emitted as standard SQL. It is a faithful description of the
 * table rather than a byte-exact copy of how it was originally created: physical storage clauses,
 * tablespaces and engine options do not survive the round trip. For reading a schema, which is the
 * point, that is the right trade.
 *
 * <p>Deliberately absent are {@code COMMENT ON} and index clauses embedded in the table body, since
 * both are dialect-specific. Column remarks are attached as line comments and indexes follow as
 * separate statements, so the output stays executable everywhere.
 */
public final class DdlBuilder {

    private DdlBuilder() {
    }

    /**
     * Presentation choices for the generated statement.
     *
     * <p>These exist because "the DDL" is not one thing: teams disagree about {@code IF NOT EXISTS},
     * indentation and whether indexes belong in the same file, and none of those arguments can be
     * settled by the extension. They are options rather than a template language on purpose - a
     * template would be a second way to describe a table, and every database would need its own
     * escape hatches from it.
     *
     * <p>What is deliberately not adjustable: how the statement is derived from metadata. Physical
     * storage clauses, tablespaces and engine options are not recoverable from JDBC metadata, so
     * there is nothing honest to expose.
     */
    public record Options(
            boolean ifNotExists,
            String indent,
            boolean includeIndexes,
            boolean quoteIdentifiers) {

        /** The longest indent that is still recognisably an indent. */
        private static final int MAX_INDENT_LENGTH = 32;

        public static final Options DEFAULT = new Options(false, "    ", true, true);

        /**
         * Reads the options from a request payload.
         *
         * Anything absent or unusable falls back to the default rather than failing the request:
         * a malformed option should not cost the user their DDL.
         */
        public static Options from(Map<String, Object> params) {
            if (params == null) {
                return DEFAULT;
            }
            return new Options(
                    Json.bool(params, "ifNotExists", DEFAULT.ifNotExists()),
                    sanitizeIndent(Json.str(params, "indent", DEFAULT.indent())),
                    Json.bool(params, "includeIndexes", DEFAULT.includeIndexes()),
                    Json.bool(params, "quoteIdentifiers", DEFAULT.quoteIdentifiers()));
        }

        /**
         * Keeps an indent that is actually an indent.
         *
         * A tab, spaces or nothing at all are all reasonable; a newline or a paragraph of text is
         * not, because the indent is emitted once per column and would produce unusable SQL.
         */
        private static String sanitizeIndent(String indent) {
            if (indent == null) {
                return DEFAULT.indent();
            }
            String cleaned = indent.replace("\r", "").replace("\n", "");
            if (cleaned.length() > MAX_INDENT_LENGTH) {
                return DEFAULT.indent();
            }
            return cleaned;
        }
    }

    /**
     * Builds the DDL for one table.
     *
     * @throws RpcException with {@code NOT_FOUND} when the driver reports no columns, which usually
     *                      means the table name did not resolve
     */
    public static String createTable(
            Connection connection,
            String catalog,
            String schema,
            String table) throws SQLException {
        return createTable(connection, catalog, schema, table, Options.DEFAULT);
    }

    /**
     * Builds the DDL for one table, with the caller's presentation choices applied.
     *
     * @throws RpcException with {@code NOT_FOUND} when the driver reports no columns, which usually
     *                      means the table name did not resolve
     */
    public static String createTable(
            Connection connection,
            String catalog,
            String schema,
            String table,
            Options options) throws SQLException {

        DatabaseMetaData meta = connection.getMetaData();
        List<ColumnInfo> columns = MetadataProvider.columns(connection, catalog, schema, table);
        if (columns.isEmpty()) {
            throw new RpcException(Protocol.ERROR_NOT_FOUND,
                    "the driver reported no columns for '" + table
                            + "', so no DDL could be generated (is the name correct?)");
        }

        // An empty quote is how every identifier helper below is told to leave names bare.
        String quote = options.quoteIdentifiers() ? MetadataSupport.identifierQuote(meta) : "";
        StringBuilder ddl = new StringBuilder(512);

        ddl.append("CREATE TABLE ");
        if (options.ifNotExists()) {
            ddl.append("IF NOT EXISTS ");
        }
        ddl.append(qualifiedName(quote, schema, table)).append(" (\n");

        // The table body is assembled as elements first, then emitted with commas inserted before
        // any trailing comment. Interleaving the two while appending is how a comma ends up after a
        // line comment, producing SQL that no database will parse.
        List<Element> elements = new ArrayList<>();
        for (ColumnInfo column : columns) {
            elements.add(new Element(columnDefinition(column, quote), columnComment(column)));
        }

        List<String> primaryKey = new ArrayList<>();
        // Kept unquoted as well: the index listing names the same columns bare, and comparing the
        // quoted form there would never match.
        List<String> primaryKeyColumns = new ArrayList<>();
        for (ColumnInfo column : columns) {
            if (column.primaryKey()) {
                primaryKeyColumns.add(column.name());
                primaryKey.add(identifier(quote, column.name()));
            }
        }
        if (!primaryKey.isEmpty()) {
            elements.add(new Element("PRIMARY KEY (" + String.join(", ", primaryKey) + ")", null));
        }
        for (String foreignKey : foreignKeyClauses(connection, catalog, schema, table, quote)) {
            elements.add(new Element(foreignKey, null));
        }

        for (int i = 0; i < elements.size(); i++) {
            Element element = elements.get(i);
            ddl.append(options.indent()).append(element.sql());
            if (i < elements.size() - 1) {
                ddl.append(',');
            }
            if (element.comment() != null && !element.comment().isBlank()) {
                ddl.append(" -- ").append(singleLine(element.comment()));
            }
            ddl.append('\n');
        }

        ddl.append(')');

        if (options.includeIndexes()) {
            appendIndexes(ddl, connection, catalog, schema, table, quote, primaryKeyColumns);
        }
        return ddl.toString();
    }

    // ------------------------------------------------------------------
    // internals
    // ------------------------------------------------------------------

    /**
     * Renders one column definition: name, type, nullability and default.
     *
     * <p>Auto-increment keywords are deliberately absent. The standard spelling is {@code GENERATED
     * ... AS IDENTITY}, MySQL wants {@code AUTO_INCREMENT}, PostgreSQL wants {@code SERIAL} or an
     * identity clause, and Oracle wants neither. Guessing would produce DDL that fails on some
     * databases, so the fact is reported as a comment instead.
     */
    private static String columnDefinition(ColumnInfo column, String quote) {
        StringBuilder text = new StringBuilder();
        text.append(identifier(quote, column.name())).append(' ').append(column.displayType());
        if (column.nullableKnown() && !column.nullable()) {
            text.append(" NOT NULL");
        }
        if (column.defaultValue() != null && !column.defaultValue().isBlank()) {
            text.append(" DEFAULT ").append(column.defaultValue());
        }
        return text.toString();
    }

    /**
     * Facts about a column that standard SQL cannot express, folded into one line comment.
     *
     * <p>Primary key membership is not repeated here: the constraint clause at the end of the table
     * body already states it, and saying it twice reads like two separate facts.
     */
    private static String columnComment(ColumnInfo column) {
        List<String> notes = new ArrayList<>(2);
        if (column.autoIncrement()) {
            notes.add("auto-increment");
        }
        if (column.generated()) {
            notes.add("generated");
        }
        if (column.remarks() != null && !column.remarks().isBlank()) {
            notes.add(column.remarks());
        }
        return notes.isEmpty() ? null : String.join("; ", notes);
    }

    /** One line of the table body, plus an optional comment emitted after its comma. */
    private record Element(String sql, String comment) {
    }

    /**
     * Builds {@code FOREIGN KEY} clauses, one per constraint.
     *
     * <p>{@code getImportedKeys} returns one row per column pair, so rows are grouped by constraint
     * name first. Without grouping, a two-column foreign key would be emitted as two separate
     * single-column constraints, which means something different.
     */
    private static List<String> foreignKeyClauses(
            Connection connection,
            String catalog,
            String schema,
            String table,
            String quote) {

        List<String> clauses = new ArrayList<>();
        Map<String, ForeignKey> groups = new LinkedHashMap<>();

        try (ResultSet rows = connection.getMetaData().getImportedKeys(catalog, schema, table)) {
            while (rows.next()) {
                String fkName = readString(rows, "FK_NAME");
                String pkTable = readString(rows, "PKTABLE_NAME");
                String pkSchema = readString(rows, "PKTABLE_SCHEM");
                String fkColumn = readString(rows, "FKCOLUMN_NAME");
                String pkColumn = readString(rows, "PKCOLUMN_NAME");
                if (fkColumn == null || pkColumn == null || pkTable == null) {
                    continue;
                }

                // A null constraint name is legal; group such rows under a synthetic key so they
                // still collapse into one clause per referenced table.
                String key = fkName != null ? fkName : "(unnamed)->" + pkSchema + '.' + pkTable;
                ForeignKey foreignKey = groups.computeIfAbsent(
                        key, ignored -> new ForeignKey(fkName, pkSchema, pkTable));
                foreignKey.columns.add(identifier(quote, fkColumn));
                foreignKey.referencedColumns.add(identifier(quote, pkColumn));
            }
        } catch (SQLException | RuntimeException failure) {
            Log.debug("foreign key lookup failed for %s: %s", table, failure.getMessage());
            return clauses;
        }

        for (ForeignKey foreignKey : groups.values()) {
            StringBuilder clause = new StringBuilder();
            if (foreignKey.name != null && !foreignKey.name.isBlank()) {
                clause.append("CONSTRAINT ").append(identifier(quote, foreignKey.name)).append(' ');
            }
            clause.append("FOREIGN KEY (").append(String.join(", ", foreignKey.columns)).append(") ")
                    .append("REFERENCES ").append(qualifiedName(quote, foreignKey.schema, foreignKey.table))
                    .append(" (").append(String.join(", ", foreignKey.referencedColumns)).append(')');
            clauses.add(clause.toString());
        }
        return clauses;
    }

    /**
     * Appends index definitions as standalone statements.
     *
     * <p>These live outside the table body because index syntax is far from uniform: MySQL inlines
     * {@code KEY ...} clauses, PostgreSQL wants a separate {@code CREATE INDEX}, and the JDBC
     * metadata does not say which form the original used.
     *
     * @param primaryKeyColumns unquoted primary key columns, in key order, used to drop the index the
     *                          primary key constraint already created
     */
    private static void appendIndexes(
            StringBuilder ddl,
            Connection connection,
            String catalog,
            String schema,
            String table,
            String quote,
            List<String> primaryKeyColumns) {

        List<IndexInfo> indexes;
        try {
            indexes = MetadataProvider.indexes(connection, catalog, schema, table);
        } catch (SQLException | RuntimeException failure) {
            Log.debug("index listing failed for %s: %s", table, failure.getMessage());
            return;
        }

        List<String> statements = indexStatements(indexes, primaryKeyColumns, schema, table, quote);
        if (statements.isEmpty()) {
            return;
        }

        ddl.append(";\n\n-- Indexes\n");
        for (String statement : statements) {
            ddl.append(statement).append('\n');
        }

        // Trailing newline from the loop leaves a stray blank; trim to keep the view tidy.
        while (ddl.length() > 0 && ddl.charAt(ddl.length() - 1) == '\n') {
            ddl.setLength(ddl.length() - 1);
        }
    }

    /**
     * Builds the {@code CREATE INDEX} statements for one table's index metadata.
     *
     * <p>Two corrections are applied here rather than in the writer:
     *
     * - <b>The primary key's own index is dropped.</b> {@code getIndexInfo} reports the index backing
     *   a primary key like any other unique index, and the table body already contains
     *   {@code PRIMARY KEY (...)}. Emitting it again produces a {@code CREATE UNIQUE INDEX} for a name
     *   most databases already own, so a script generated this way always fails on its first index.
     *   The match is on the column set, not the name, because drivers name it inconsistently
     *   ({@code xxx_pkey}, {@code PRIMARY}, a source-specific label).
     * - <b>Sort direction is preserved.</b> {@code getIndexInfo} reports {@code ASC_OR_DESC} and the
     *   metadata already carried it, but only the column list used to be emitted - a descending index
     *   silently became ascending.
     *
     * <p>Package-private and free of JDBC so the rules above can be tested without a database.
     */
    static List<String> indexStatements(
            List<IndexInfo> indexes,
            List<String> primaryKeyColumns,
            String schema,
            String table,
            String quote) {

        Map<String, List<IndexInfo>> grouped = new LinkedHashMap<>();
        for (IndexInfo index : indexes) {
            if (index == null || index.name() == null || index.name().isBlank()) {
                continue;
            }
            grouped.computeIfAbsent(index.name(), ignored -> new ArrayList<>()).add(index);
        }

        Set<String> primaryKey = primaryKeyColumns == null ? Set.of() : new HashSet<>(primaryKeyColumns);
        List<String> statements = new ArrayList<>(grouped.size());
        for (List<IndexInfo> columns : grouped.values()) {
            IndexInfo first = columns.get(0);
            columns.sort((a, b) -> Integer.compare(a.ordinal(), b.ordinal()));

            if (first.unique() && !primaryKey.isEmpty() && sameColumnSet(columns, primaryKey)) {
                Log.debug("Skipping index '%s': it is the primary key's own index", first.name());
                continue;
            }

            StringBuilder statement = new StringBuilder("CREATE ");
            if (first.unique()) {
                statement.append("UNIQUE ");
            }
            statement.append("INDEX ").append(identifier(quote, first.name()))
                    .append(" ON ").append(qualifiedName(quote, schema, table)).append(" (");
            for (int i = 0; i < columns.size(); i++) {
                if (i > 0) {
                    statement.append(", ");
                }
                statement.append(identifier(quote, columns.get(i).columnName()));
                String direction = columns.get(i).ascending();
                // "A" is the driver's normal form and standard SQL's default, so only a genuine
                // descending direction needs spelling out.
                if (direction != null && !direction.isBlank() && !"A".equalsIgnoreCase(direction)) {
                    statement.append(" DESC");
                }
            }
            statements.add(statement.append(");").toString());
        }
        return statements;
    }

    /** Whether an index covers exactly the primary key's columns, regardless of order. */
    private static boolean sameColumnSet(List<IndexInfo> indexColumns, Set<String> primaryKeyColumns) {
        if (indexColumns.size() != primaryKeyColumns.size()) {
            return false;
        }
        Set<String> indexColumnNames = new HashSet<>(indexColumns.size() * 2);
        for (IndexInfo column : indexColumns) {
            if (column.columnName() == null || !indexColumnNames.add(column.columnName())) {
                return false;
            }
        }
        return indexColumnNames.equals(primaryKeyColumns);
    }

    /**
     * Quotes an identifier using the database's own quote character.
     *
     * <p>When the driver reports no quoting support, the name is returned bare. Embedded quote
     * characters are doubled, which is the escape rule standard SQL specifies and every mainstream
     * database follows.
     */
    public static String identifier(String quote, String name) {
        if (quote == null || quote.isEmpty() || name == null) {
            return name;
        }
        return quote + name.replace(quote, quote + quote) + quote;
    }

    private static String qualifiedName(String quote, String schema, String table) {
        if (schema == null || schema.isEmpty()) {
            return identifier(quote, table);
        }
        return identifier(quote, schema) + '.' + identifier(quote, table);
    }

    /** Collapses a comment so it cannot terminate the line it is appended to. */
    private static String singleLine(String text) {
        return text.replace('\r', ' ').replace('\n', ' ').trim();
    }

    private static String readString(ResultSet rows, String label) {
        try {
            return rows.getString(label);
        } catch (SQLException | RuntimeException ignored) {
            return null;
        }
    }

    /** Accumulates the columns of one foreign key constraint as the result set is walked. */
    private static final class ForeignKey {

        final String name;
        final String schema;
        final String table;
        final List<String> columns = new ArrayList<>();
        final List<String> referencedColumns = new ArrayList<>();

        ForeignKey(String name, String schema, String table) {
            this.name = name;
            this.schema = schema;
            this.table = table;
        }
    }
}
