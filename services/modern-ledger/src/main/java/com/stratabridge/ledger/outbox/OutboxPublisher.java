package com.stratabridge.ledger.outbox;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * Relays outbox rows to Kafka (reverse-sync integration events for the legacy core). At-least-once:
 * a crash between send and commit re-sends, so consumers must dedupe on the CloudEvent id.
 */
@Component
public class OutboxPublisher {
    private static final Logger log = LoggerFactory.getLogger(OutboxPublisher.class);

    private record Row(UUID id, String aggregateId, String payload) {}

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;
    private final TransactionTemplate tx;
    private final String topic;

    public OutboxPublisher(JdbcClient jdbc, KafkaTemplate<String, String> kafka, PlatformTransactionManager tm,
                           @Value("${ledger.outbox.topic}") String topic) {
        this.jdbc = jdbc;
        this.kafka = kafka;
        this.tx = new TransactionTemplate(tm);
        this.topic = topic;
    }

    @Scheduled(fixedDelayString = "${ledger.outbox.poll-ms:1000}")
    public void publish() {
        try {
            tx.executeWithoutResult(status -> {
                List<Row> rows = jdbc.sql("""
                        SELECT id, aggregate_id, payload::text AS payload FROM outbox_event
                         WHERE published_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED
                        """).query((rs, i) -> new Row(rs.getObject("id", UUID.class), rs.getString("aggregate_id"),
                        rs.getString("payload"))).list();
                for (Row r : rows) {
                    try {
                        kafka.send(topic, r.aggregateId(), r.payload()).get(5, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(e);
                    } catch (Exception e) {
                        throw new IllegalStateException("kafka send failed", e);
                    }
                    jdbc.sql("UPDATE outbox_event SET published_at = now() WHERE id = :id").param("id", r.id()).update();
                }
            });
        } catch (Exception e) {
            log.warn("Outbox publish failed, will retry: {}", e.getMessage());
        }
    }
}
