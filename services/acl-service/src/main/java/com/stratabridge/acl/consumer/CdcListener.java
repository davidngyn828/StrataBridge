package com.stratabridge.acl.consumer;

import com.stratabridge.acl.idempotency.DedupStore;
import com.stratabridge.acl.sink.LedgerClient;
import com.stratabridge.acl.translate.CloudEvent;
import com.stratabridge.acl.translate.LegacyTranslator;
import io.micrometer.core.instrument.MeterRegistry;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class CdcListener {
    private static final Logger log = LoggerFactory.getLogger(CdcListener.class);

    private final LegacyTranslator translator;
    private final DedupStore dedup;
    private final LedgerClient ledger;
    private final MeterRegistry metrics;

    public CdcListener(LegacyTranslator translator, DedupStore dedup, LedgerClient ledger, MeterRegistry metrics) {
        this.translator = translator;
        this.dedup = dedup;
        this.ledger = ledger;
        this.metrics = metrics;
    }

    @KafkaListener(topics = {LegacyTranslator.TOPIC_CUSTOMERS, LegacyTranslator.TOPIC_ACCOUNTS})
    public void onChange(ConsumerRecord<String, String> record) {
        if (record.value() == null) return; // tombstone

        LegacyTranslator.Result result = translator.translate(record.topic(), record.value());
        if (result.dropped()) {
            metrics.counter("acl.events.dropped", "reason", result.dropReason()).increment();
            log.info("Dropped {}-{}@{} reason={}", record.topic(), record.partition(), record.offset(), result.dropReason());
            return;
        }

        for (CloudEvent event : result.events()) {
            // Key = event id (table + pk + WAL position) + legacy TXN_ID where present.
            String key = event.id() + ":" + event.data().getOrDefault("legacyTxnId", "-");
            if (dedup.alreadyDelivered(key)) {
                metrics.counter("acl.events.duplicate").increment();
                continue;
            }
            ledger.send(event); // throws -> retry/DLQ; offset is committed only after success
            dedup.markDelivered(key);
            metrics.counter("acl.events.forwarded", "type", event.type()).increment();
        }
    }
}
