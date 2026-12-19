package com.stratabridge.acl.translate;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure translation of Debezium change events (legacy schema) into clean domain CloudEvents.
 * Holds all knowledge of legacy encodings so nothing downstream ever sees them.
 */
@Component
public class LegacyTranslator {
    public static final String TOPIC_ACCOUNTS = "legacy.public.acct_ldgr";
    public static final String TOPIC_CUSTOMERS = "legacy.public.cust_mstr";

    /** Either events to forward, or the reason nothing is forwarded. */
    public record Result(List<CloudEvent> events, String dropReason) {
        static Result forward(List<CloudEvent> events) { return new Result(events, null); }
        static Result drop(String reason) { return new Result(List.of(), reason); }
        public boolean dropped() { return dropReason != null; }
    }

    private final ObjectMapper json;

    public LegacyTranslator(ObjectMapper json) {
        this.json = json;
    }

    public Result translate(String topic, String value) {
        JsonNode root;
        try {
            root = json.readTree(value);
        } catch (JsonProcessingException e) {
            throw new TranslationException("Payload is not valid JSON", e);
        }
        if (root == null || !root.isObject()) throw new TranslationException("Payload is not a Debezium envelope");

        String op = root.path("op").asText("");
        JsonNode before = row(root.get("before"));
        JsonNode after = row(root.get("after"));
        Instant time = root.hasNonNull("ts_ms") ? Instant.ofEpochMilli(root.get("ts_ms").asLong()) : Instant.now();
        long position = root.path("source").path("lsn").asLong(root.path("ts_ms").asLong(0));

        return switch (topic) {
            case TOPIC_ACCOUNTS -> account(op, before, after, time, position);
            case TOPIC_CUSTOMERS -> customer(op, after, time, position);
            default -> throw new TranslationException("Unexpected topic " + topic);
        };
    }

    // ------------------------------------------------------------------ customers

    private Result customer(String op, JsonNode after, Instant time, long position) {
        switch (op) {
            case "r", "c", "u" -> { /* upsert below */ }
            case "d" -> { return Result.drop("CUSTOMER_DELETE_IGNORED"); }
            default -> throw new TranslationException("Unsupported op '" + op + "'");
        }
        if (after == null) throw new TranslationException("Customer event without 'after' image");

        String customerId = str(after, "cust_no");
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("customerId", customerId);
        data.put("name", str(after, "cust_nm"));
        data.put("status", customerStatus(str(after, "stat_cd")));
        data.put("createdAt", JulianDate.toIso(str(after, "crt_dt_jul")));
        return Result.forward(List.of(CloudEvent.of("cust_mstr:" + customerId + ":" + position,
                "customer.synced.v1", customerId, time, data)));
    }

    static String customerStatus(String code) {
        return switch (code) {
            case "A" -> "ACTIVE";
            case "I" -> "INACTIVE";
            case "F" -> "FROZEN";
            default -> throw new TranslationException("Unknown STAT_CD '" + code + "'");
        };
    }

    // ------------------------------------------------------------------- accounts

    private Result account(String op, JsonNode before, JsonNode after, Instant time, long position) {
        // Bidirectional-sync guard: rows last written by the modern side must not echo back into it.
        JsonNode origin = "d".equals(op) ? before : after;
        if (origin != null && "MOD".equals(origin.path("lst_updt_src").asText().trim())) {
            return Result.drop("LST_UPDT_SRC_MOD");
        }

        return switch (op) {
            case "r", "c" -> opened(requireRow(after, "after"), time, position);
            case "u" -> updated(requireRow(before, "before"), requireRow(after, "after"), time, position);
            case "d" -> {
                String id = str(requireRow(before, "before"), "acct_id");
                yield Result.forward(List.of(CloudEvent.of("acct_ldgr:" + id + ":" + position + ":closed",
                        "account.closed.v1", id, time, new LinkedHashMap<>(Map.of("accountId", id)))));
            }
            default -> throw new TranslationException("Unsupported op '" + op + "'");
        };
    }

    private Result opened(JsonNode after, Instant time, long position) {
        String id = str(after, "acct_id");
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("accountId", id);
        data.put("customerId", str(after, "cust_no"));
        data.put("balanceCents", lng(after, "bal_amt_cts"));
        data.put("overdraftLimitCents", lng(after, "od_lmt_cts"));
        return Result.forward(List.of(CloudEvent.of("acct_ldgr:" + id + ":" + position + ":opened",
                "account.opened.v1", id, time, data)));
    }

    /** Flat balance updates become immutable ledger movements (credit/debit of the delta). */
    private Result updated(JsonNode before, JsonNode after, Instant time, long position) {
        String id = str(after, "acct_id");
        long delta = lng(after, "bal_amt_cts") - lng(before, "bal_amt_cts");
        long oldLimit = lng(before, "od_lmt_cts");
        long newLimit = lng(after, "od_lmt_cts");

        List<CloudEvent> events = new ArrayList<>(2);
        if (delta != 0) {
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("accountId", id);
            data.put("amountCents", Math.abs(delta));
            data.put("balanceAfterCents", lng(after, "bal_amt_cts"));
            data.put("legacyTxnId", str(after, "lst_txn_id"));
            events.add(CloudEvent.of("acct_ldgr:" + id + ":" + position + ":balance",
                    delta > 0 ? "account.credited.v1" : "account.debited.v1", id, time, data));
        }
        if (oldLimit != newLimit) {
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("accountId", id);
            data.put("overdraftLimitCents", newLimit);
            events.add(CloudEvent.of("acct_ldgr:" + id + ":" + position + ":limit",
                    "account.overdraft-limit-changed.v1", id, time, data));
        }
        return events.isEmpty() ? Result.drop("NO_FINANCIAL_CHANGE") : Result.forward(events);
    }

    // -------------------------------------------------------------------- helpers

    private static JsonNode row(JsonNode n) {
        return (n == null || n.isNull() || n.isMissingNode()) ? null : n;
    }

    private static JsonNode requireRow(JsonNode n, String name) {
        if (n == null) {
            throw new TranslationException("Event has no '" + name + "' image (is REPLICA IDENTITY FULL set?)");
        }
        return n;
    }

    /** CHAR(n) columns arrive blank-padded; trim them. */
    private static String str(JsonNode row, String field) {
        JsonNode n = row.get(field);
        if (n == null || n.isNull()) throw new TranslationException("Missing field '" + field + "'");
        String s = n.asText().trim();
        if (s.isEmpty() && !field.equals("lst_txn_id")) throw new TranslationException("Empty field '" + field + "'");
        return s;
    }

    private static long lng(JsonNode row, String field) {
        JsonNode n = row.get(field);
        if (n == null || !n.isIntegralNumber()) throw new TranslationException("Field '" + field + "' is not an integer");
        return n.asLong();
    }
}
