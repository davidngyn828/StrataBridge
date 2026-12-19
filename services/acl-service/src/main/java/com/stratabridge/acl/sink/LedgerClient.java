package com.stratabridge.acl.sink;

import com.stratabridge.acl.translate.CloudEvent;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.util.Set;

@Component
public class LedgerClient {
    private static final MediaType CLOUD_EVENTS = MediaType.parseMediaType("application/cloudevents+json");
    /** Statuses that can resolve themselves (e.g. account not applied yet): retried, not dead-lettered. */
    private static final Set<Integer> TRANSIENT_4XX = Set.of(404, 408, 409, 425, 429);

    private final RestClient client;

    public LedgerClient(@Value("${acl.modern-ledger-url}") String baseUrl) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(2000);
        factory.setReadTimeout(5000);
        this.client = RestClient.builder().baseUrl(baseUrl).requestFactory(factory).build();
    }

    /** Delivers one event. Throws on any failure; 5xx/transient 4xx are retried by the listener error handler. */
    public void send(CloudEvent event) {
        client.post().uri("/internal/v1/events")
                .contentType(CLOUD_EVENTS)
                .body(event)
                .retrieve()
                .onStatus(status -> status.is4xxClientError(), (req, res) -> {
                    int code = res.getStatusCode().value();
                    String msg = "modern-ledger returned " + code + " for " + event.type() + " " + event.id();
                    if (TRANSIENT_4XX.contains(code)) throw new IllegalStateException(msg);
                    throw new LedgerRejectedException(msg);
                })
                .toBodilessEntity();
    }
}
