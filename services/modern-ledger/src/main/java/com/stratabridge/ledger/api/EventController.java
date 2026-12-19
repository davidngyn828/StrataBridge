package com.stratabridge.ledger.api;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.JsonNode;
import com.stratabridge.ledger.service.EventApplyService;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/** Internal ingestion endpoint for the ACL. Not part of the public API surface. */
@RestController
@RequestMapping("/internal/v1/events")
public class EventController {
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record CloudEventIn(String specversion, String id, String source, String type, String subject, JsonNode data) {}

    private final EventApplyService events;

    public EventController(EventApplyService events) {
        this.events = events;
    }

    @PostMapping(consumes = {"application/cloudevents+json", "application/json"})
    public Map<String, String> receive(@RequestBody CloudEventIn event) {
        try {
            return Map.of("result", events.apply(event.id(), event.type(), event.data()).name());
        } catch (DuplicateKeyException e) {
            // Lost a race with a concurrent delivery of the same event: already applied.
            return Map.of("result", EventApplyService.Result.DUPLICATE.name());
        }
    }
}
