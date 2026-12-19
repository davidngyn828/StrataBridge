package com.stratabridge.acl.consumer;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.stratabridge.acl.idempotency.DedupStore;
import com.stratabridge.acl.sink.LegacyClient;
import com.stratabridge.acl.translate.TranslationException;
import io.micrometer.core.instrument.MeterRegistry;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

/**
 * Reverse path: modern-ledger integration events -> legacy core, so legacy reporting/batch jobs and
 * not-yet-migrated segments see canary transactions. The legacy write is tagged SRC=MOD, which the
 * forward path drops, so the change cannot echo back into modern-ledger.
 */
@Component
public class ReverseSyncListener {
    private static final Logger log = LoggerFactory.getLogger(ReverseSyncListener.class);
    static final String TRANSFER_COMPLETED = "com.stratabridge.transfer.completed.v1";

    private final ObjectMapper json;
    private final LegacyClient legacy;
    private final DedupStore dedup;
    private final MeterRegistry metrics;

    public ReverseSyncListener(ObjectMapper json, LegacyClient legacy, DedupStore dedup, MeterRegistry metrics) {
        this.json = json;
        this.legacy = legacy;
        this.dedup = dedup;
        this.metrics = metrics;
    }

    @KafkaListener(topics = "${acl.reverse-topic}")
    public void onIntegrationEvent(ConsumerRecord<String, String> record) {
        if (record.value() == null) return;
        JsonNode ce;
        try {
            ce = json.readTree(record.value());
        } catch (JsonProcessingException e) {
            throw new TranslationException("Integration event is not valid JSON", e);
        }
        if (!TRANSFER_COMPLETED.equals(ce.path("type").asText())) {
            metrics.counter("acl.reverse.ignored").increment();
            return;
        }
        JsonNode d = ce.path("data");
        String transferId = d.path("transferId").asText("");
        String from = d.path("fromAccountId").asText("");
        String to = d.path("toAccountId").asText("");
        long amount = d.path("amountCents").asLong(0);
        if (transferId.isBlank() || from.isBlank() || to.isBlank() || amount <= 0) {
            throw new TranslationException("Malformed transfer.completed event " + ce.path("id").asText());
        }

        String key = "rev:" + ce.path("id").asText();
        if (dedup.alreadyDelivered(key)) {
            metrics.counter("acl.reverse.duplicate").increment();
            return;
        }
        // Two sides of one transfer; the legacy journal is keyed (txn, account), so a retry after a
        // partial failure re-applies only the side that did not land.
        legacy.applyDelta(transferId, from, -amount);
        legacy.applyDelta(transferId, to, amount);
        dedup.markDelivered(key);
        metrics.counter("acl.reverse.applied").increment();
        log.info("Reverse-synced transfer {} ({} -> {}, {} cents)", transferId, from, to, amount);
    }
}
