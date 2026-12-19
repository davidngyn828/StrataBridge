package com.stratabridge.acl.translate;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static com.stratabridge.acl.translate.LegacyTranslator.TOPIC_ACCOUNTS;
import static com.stratabridge.acl.translate.LegacyTranslator.TOPIC_CUSTOMERS;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LegacyTranslatorTest {
    private final LegacyTranslator translator = new LegacyTranslator(new ObjectMapper());

    private static String acct(long bal, long od, String src, String txn) {
        return """
                {"acct_id":"ACCT0000001","cust_no":"C000000001","bal_amt_cts":%d,"od_lmt_cts":%d,
                 "lst_updt_src":"%s","lst_txn_id":"%s"}""".formatted(bal, od, src, txn);
    }

    private static String envelope(String op, String before, String after) {
        return """
                {"before":%s,"after":%s,"source":{"lsn":4242},"op":"%s","ts_ms":1766016000000}"""
                .formatted(before, after, op);
    }

    @Test
    void julianDateBecomesIsoInstant() {
        assertThat(JulianDate.toIso("2026352")).isEqualTo("2026-12-18T00:00:00Z");
        assertThat(JulianDate.toIso("2024366")).isEqualTo("2024-12-31T00:00:00Z"); // leap year
        assertThat(JulianDate.toIso("2019074")).isEqualTo("2019-03-15T00:00:00Z");
    }

    @Test
    void invalidJulianDatesAreRejected() {
        assertThatThrownBy(() -> JulianDate.toIso("2025366")).isInstanceOf(TranslationException.class); // not a leap year
        assertThatThrownBy(() -> JulianDate.toIso("2025000")).isInstanceOf(TranslationException.class);
        assertThatThrownBy(() -> JulianDate.toIso("20250")).isInstanceOf(TranslationException.class);
        assertThatThrownBy(() -> JulianDate.toIso(null)).isInstanceOf(TranslationException.class);
    }

    @Test
    void customerSnapshotMapsStatusAndJulianDate() {
        String after = """
                {"cust_no":"C000000004","cust_nm":"EDSGER DIJKSTRA","stat_cd":"I","crt_dt_jul":"2024020"}""";
        var result = translator.translate(TOPIC_CUSTOMERS, envelope("r", "null", after));

        assertThat(result.events()).hasSize(1);
        CloudEvent e = result.events().get(0);
        assertThat(e.type()).isEqualTo("com.stratabridge.customer.synced.v1");
        assertThat(e.data()).containsEntry("customerId", "C000000004")
                .containsEntry("status", "INACTIVE")
                .containsEntry("createdAt", "2024-01-20T00:00:00Z");
    }

    @Test
    void unknownCustomerStatusIsPoison() {
        String after = """
                {"cust_no":"C000000004","cust_nm":"X","stat_cd":"Z","crt_dt_jul":"2024020"}""";
        assertThatThrownBy(() -> translator.translate(TOPIC_CUSTOMERS, envelope("r", "null", after)))
                .isInstanceOf(TranslationException.class);
    }

    @Test
    void accountSnapshotBecomesOpened() {
        var result = translator.translate(TOPIC_ACCOUNTS, envelope("r", "null", acct(1250000, 0, "LEG", "SEED-0001")));
        CloudEvent e = result.events().get(0);
        assertThat(e.type()).isEqualTo("com.stratabridge.account.opened.v1");
        assertThat(e.data()).containsEntry("accountId", "ACCT0000001").containsEntry("balanceCents", 1250000L);
        assertThat(e.id()).isEqualTo("acct_ldgr:ACCT0000001:4242:opened");
    }

    @Test
    void positiveDeltaBecomesCredit() {
        var result = translator.translate(TOPIC_ACCOUNTS,
                envelope("u", acct(1250000, 0, "LEG", "SEED-0001"), acct(1255000, 0, "LEG", "T-1001")));
        CloudEvent e = result.events().get(0);
        assertThat(e.type()).isEqualTo("com.stratabridge.account.credited.v1");
        assertThat(e.data()).containsEntry("amountCents", 5000L)
                .containsEntry("balanceAfterCents", 1255000L)
                .containsEntry("legacyTxnId", "T-1001");
    }

    @Test
    void negativeDeltaBecomesDebit() {
        var result = translator.translate(TOPIC_ACCOUNTS,
                envelope("u", acct(1255000, 0, "LEG", "T-1001"), acct(1242655, 0, "LEG", "T-1002")));
        CloudEvent e = result.events().get(0);
        assertThat(e.type()).isEqualTo("com.stratabridge.account.debited.v1");
        assertThat(e.data()).containsEntry("amountCents", 12345L);
    }

    @Test
    void modernOriginatedChangesAreDroppedToPreventEcho() {
        var result = translator.translate(TOPIC_ACCOUNTS,
                envelope("u", acct(1000, 0, "LEG", "A"), acct(2000, 0, "MOD", "B")));
        assertThat(result.dropped()).isTrue();
        assertThat(result.dropReason()).isEqualTo("LST_UPDT_SRC_MOD");
        assertThat(result.events()).isEmpty();
    }

    @Test
    void overdraftLimitChangeEmitsLimitEvent() {
        var result = translator.translate(TOPIC_ACCOUNTS,
                envelope("u", acct(1000, 0, "LEG", "A"), acct(1000, 5000, "LEG", "A")));
        assertThat(result.events()).hasSize(1);
        assertThat(result.events().get(0).type()).isEqualTo("com.stratabridge.account.overdraft-limit-changed.v1");
    }

    @Test
    void updateWithNoFinancialChangeIsDropped() {
        var result = translator.translate(TOPIC_ACCOUNTS,
                envelope("u", acct(1000, 0, "LEG", "A"), acct(1000, 0, "LEG", "B")));
        assertThat(result.dropReason()).isEqualTo("NO_FINANCIAL_CHANGE");
    }

    @Test
    void missingBeforeImageIsPoison() {
        assertThatThrownBy(() -> translator.translate(TOPIC_ACCOUNTS, envelope("u", "null", acct(1, 0, "LEG", "A"))))
                .isInstanceOf(TranslationException.class).hasMessageContaining("REPLICA IDENTITY");
    }

    @Test
    void garbagePayloadIsPoison() {
        assertThatThrownBy(() -> translator.translate(TOPIC_ACCOUNTS, "not json"))
                .isInstanceOf(TranslationException.class);
    }
}
