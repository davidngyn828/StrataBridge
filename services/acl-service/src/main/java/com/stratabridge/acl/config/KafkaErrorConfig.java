package com.stratabridge.acl.config;

import com.stratabridge.acl.sink.LedgerRejectedException;
import com.stratabridge.acl.sink.LegacyRejectedException;
import com.stratabridge.acl.translate.TranslationException;
import org.apache.kafka.common.TopicPartition;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.FixedBackOff;

@Configuration
public class KafkaErrorConfig {
    /**
     * Transient failures are retried 3 times (1s apart) before dead-lettering. Poison records
     * (untranslatable, permanently rejected) skip retries. The failing record, with exception
     * headers, lands on the DLQ so the partition keeps flowing.
     */
    @Bean
    DefaultErrorHandler errorHandler(KafkaTemplate<?, ?> template, @Value("${acl.dlq-topic}") String dlqTopic) {
        var recoverer = new DeadLetterPublishingRecoverer(template, (record, ex) -> new TopicPartition(dlqTopic, -1));
        var handler = new DefaultErrorHandler(recoverer, new FixedBackOff(1000L, 3));
        handler.addNotRetryableExceptions(TranslationException.class, LedgerRejectedException.class, LegacyRejectedException.class);
        return handler;
    }
}
