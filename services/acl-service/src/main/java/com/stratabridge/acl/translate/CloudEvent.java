package com.stratabridge.acl.translate;

import java.time.Instant;
import java.util.Map;

/** CloudEvents 1.0 structured-mode envelope. */
public record CloudEvent(
        String specversion,
        String id,
        String source,
        String type,
        String subject,
        String time,
        String datacontenttype,
        Map<String, Object> data) {

    public static final String SOURCE = "/stratabridge/acl/legacy-core";
    public static final String TYPE_PREFIX = "com.stratabridge.";

    public static CloudEvent of(String id, String shortType, String subject, Instant time, Map<String, Object> data) {
        return new CloudEvent("1.0", id, SOURCE, TYPE_PREFIX + shortType, subject, time.toString(), "application/json", data);
    }
}
