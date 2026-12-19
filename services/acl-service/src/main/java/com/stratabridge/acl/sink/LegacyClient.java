package com.stratabridge.acl.sink;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.util.LinkedHashMap;
import java.util.Map;

/** Reverse-sync adapter: speaks the legacy core's cryptic dialect so nothing else has to. */
@Component
public class LegacyClient {
    private final RestClient client;

    public LegacyClient(@Value("${acl.legacy-url}") String baseUrl) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(2000);
        factory.setReadTimeout(5000);
        this.client = RestClient.builder().baseUrl(baseUrl).requestFactory(factory).build();
    }

    /** Applies a signed cents delta, tagged SRC=MOD. Idempotent on (txnId, accountId) in the legacy core. */
    public void applyDelta(String txnId, String accountId, long deltaCents) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("TXN_ID", txnId);
        body.put("ACCT_ID", accountId);
        body.put("DELTA_CTS", deltaCents);
        body.put("SRC", "MOD");
        client.post().uri("/legacy/sync").contentType(MediaType.APPLICATION_JSON).body(body)
                .retrieve()
                .onStatus(status -> status.is4xxClientError(), (req, res) -> {
                    throw new LegacyRejectedException("legacy-core returned " + res.getStatusCode().value()
                            + " for sync " + txnId + "/" + accountId);
                })
                .toBodilessEntity();
    }
}
