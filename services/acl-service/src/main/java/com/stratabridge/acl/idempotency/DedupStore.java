package com.stratabridge.acl.idempotency;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import java.time.Duration;

/**
 * Redis cache of events already delivered downstream. It is an optimisation, not the source of truth:
 * modern-ledger deduplicates on the CloudEvent id as well, so this fails open when Redis is unavailable.
 */
@Component
public class DedupStore {
    private static final Logger log = LoggerFactory.getLogger(DedupStore.class);
    private static final String PREFIX = "acl:dedup:";

    private final StringRedisTemplate redis;
    private final Duration ttl;

    public DedupStore(StringRedisTemplate redis, @Value("${acl.dedup-ttl}") Duration ttl) {
        this.redis = redis;
        this.ttl = ttl;
    }

    public boolean alreadyDelivered(String key) {
        try {
            return Boolean.TRUE.equals(redis.hasKey(PREFIX + key));
        } catch (Exception e) {
            log.warn("Dedup cache unavailable (failing open): {}", e.getMessage());
            return false;
        }
    }

    public void markDelivered(String key) {
        try {
            redis.opsForValue().set(PREFIX + key, "1", ttl);
        } catch (Exception e) {
            log.warn("Dedup cache write failed: {}", e.getMessage());
        }
    }
}
