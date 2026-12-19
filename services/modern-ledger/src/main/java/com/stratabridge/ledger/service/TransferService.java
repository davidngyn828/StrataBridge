package com.stratabridge.ledger.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.stratabridge.ledger.api.ApiException;
import com.stratabridge.ledger.api.Dtos.TransferRequest;
import com.stratabridge.ledger.api.Dtos.TransferResponse;
import com.stratabridge.ledger.repo.AccountRepository;
import com.stratabridge.ledger.repo.AccountRow;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Account-to-account transfer: double-entry (one DEBIT + one CREDIT), optimistic locking on account
 * versions, and Idempotency-Key replay. The whole unit of work (balances, journal, outbox, idempotency
 * record) commits atomically; version conflicts and idempotency races re-run the unit of work.
 */
@Service
public class TransferService {
    private static final Logger log = LoggerFactory.getLogger(TransferService.class);
    private static final int MAX_ATTEMPTS = 6;

    public record Outcome(TransferResponse response, boolean replayed) {}

    private static final class OptimisticConflict extends RuntimeException {
        OptimisticConflict() { super(null, null, false, false); }
    }

    private final TransactionTemplate tx;
    private final AccountRepository accounts;
    private final JdbcClient jdbc;
    private final ObjectMapper json;

    public TransferService(PlatformTransactionManager tm, AccountRepository accounts, JdbcClient jdbc, ObjectMapper json) {
        this.tx = new TransactionTemplate(tm);
        this.accounts = accounts;
        this.jdbc = jdbc;
        this.json = json;
    }

    public Outcome transfer(String idempotencyKey, TransferRequest req) {
        if (idempotencyKey.length() > 128 || idempotencyKey.isBlank()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "invalid-idempotency-key", "Idempotency-Key must be 1-128 characters");
        }
        String hash = sha256(req.fromAccountId() + "|" + req.toAccountId() + "|" + req.amountCents());
        for (int attempt = 1; ; attempt++) {
            try {
                return tx.execute(status -> unitOfWork(idempotencyKey, hash, req));
            } catch (OptimisticConflict | DuplicateKeyException | PessimisticLockingFailureException e) {
                // PessimisticLockingFailure = deadlock/lock timeout victim: safe to re-run the whole unit of work.
                if (attempt >= MAX_ATTEMPTS) {
                    throw new ApiException(HttpStatus.CONFLICT, "concurrent-update",
                            "Account was modified concurrently; retry with the same Idempotency-Key");
                }
                log.debug("retrying transfer {} (attempt {}): {}", idempotencyKey, attempt, e.getClass().getSimpleName());
                sleepQuietly(ThreadLocalRandom.current().nextLong(5, 25) * attempt);
            }
        }
    }

    private Outcome unitOfWork(String key, String hash, TransferRequest req) {
        Optional<StoredResponse> prior = findPrior(key);
        if (prior.isPresent()) {
            if (!prior.get().hash().equals(hash)) {
                throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "idempotency-key-reuse",
                        "Idempotency-Key was already used with a different request");
            }
            return new Outcome(read(prior.get().body()), true);
        }

        Plan plan = plan(req);
        AccountRow from = plan.from(), to = plan.to();
        long newFrom = plan.newFrom(), newTo = plan.newTo();
        // Always lock in a canonical (id) order, whatever the transfer direction. Otherwise A->B and B->A
        // running concurrently each hold one row and wait for the other: a deadlock.
        boolean fromFirst = from.id().compareTo(to.id()) < 0;
        int first = fromFirst
                ? accounts.updateBalanceIfVersion(from.id(), newFrom, from.version())
                : accounts.updateBalanceIfVersion(to.id(), newTo, to.version());
        int second = fromFirst
                ? accounts.updateBalanceIfVersion(to.id(), newTo, to.version())
                : accounts.updateBalanceIfVersion(from.id(), newFrom, from.version());
        if (first == 0 || second == 0) {
            throw new OptimisticConflict(); // rolls back any partial update
        }

        String transferId = UUID.randomUUID().toString();
        accounts.insertEntry(transferId + ":D", from.id(), transferId, "DEBIT", req.amountCents(), newFrom, "MODERN", to.id());
        accounts.insertEntry(transferId + ":C", to.id(), transferId, "CREDIT", req.amountCents(), newTo, "MODERN", from.id());

        TransferResponse response = new TransferResponse(transferId, "COMPLETED", from.id(), to.id(),
                req.amountCents(), newFrom, newTo, Instant.now());
        String body = write(response);

        writeOutbox(transferId, response);
        jdbc.sql("INSERT INTO idempotency_key (key, request_hash, response_status, response_body) VALUES (:k, :h, 201, :b)")
                .param("k", key).param("h", hash).param("b", body).update();
        return new Outcome(response, false);
    }

    private record Plan(AccountRow from, AccountRow to, long newFrom, long newTo) {}

    /** Validates a transfer against current state and computes the resulting balances. No writes. */
    private Plan plan(TransferRequest req) {
        if (req.fromAccountId().equals(req.toAccountId())) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "same-account", "Cannot transfer to the same account");
        }
        AccountRow from = accounts.find(req.fromAccountId())
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + req.fromAccountId() + " not found"));
        AccountRow to = accounts.find(req.toAccountId())
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + req.toAccountId() + " not found"));
        requireActive(from);
        requireActive(to);
        if (from.balanceCents() - req.amountCents() < -from.overdraftLimitCents()) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "insufficient-funds", "Insufficient funds in " + from.id());
        }
        return new Plan(from, to, from.balanceCents() - req.amountCents(), to.balanceCents() + req.amountCents());
    }

    /**
     * Side-effect-free evaluation used by the strangler router's shadow mode: same validation and
     * resulting balances as a real transfer, but nothing is written (no journal, no outbox, no key).
     */
    public TransferResponse dryRun(TransferRequest req) {
        Plan p = plan(req);
        return new TransferResponse("DRY-RUN", "DRY_RUN_OK", p.from().id(), p.to().id(), req.amountCents(),
                p.newFrom(), p.newTo(), Instant.now());
    }

    private void writeOutbox(String transferId, TransferResponse r) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("transferId", r.transferId());
        data.put("fromAccountId", r.fromAccountId());
        data.put("toAccountId", r.toAccountId());
        data.put("amountCents", r.amountCents());
        data.put("fromBalanceCents", r.fromBalanceCents());
        data.put("toBalanceCents", r.toBalanceCents());
        data.put("originSystem", "MODERN");
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("specversion", "1.0");
        event.put("id", UUID.randomUUID().toString());
        event.put("source", "/stratabridge/modern-ledger");
        event.put("type", "com.stratabridge.transfer.completed.v1");
        event.put("subject", transferId);
        event.put("time", r.createdAt().toString());
        event.put("datacontenttype", "application/json");
        event.put("data", data);
        jdbc.sql("INSERT INTO outbox_event (id, aggregate_id, type, payload) VALUES (:id, :a, :t, CAST(:p AS jsonb))")
                .param("id", UUID.randomUUID()).param("a", transferId)
                .param("t", "com.stratabridge.transfer.completed.v1").param("p", write(event)).update();
    }

    private static void requireActive(AccountRow a) {
        if (!"ACTIVE".equals(a.status())) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "account-not-active",
                    "Account " + a.id() + " is " + a.status());
        }
    }

    private record StoredResponse(String hash, String body) {}

    private Optional<StoredResponse> findPrior(String key) {
        return jdbc.sql("SELECT request_hash, response_body FROM idempotency_key WHERE key = :k").param("k", key)
                .query((rs, i) -> new StoredResponse(rs.getString("request_hash"), rs.getString("response_body"))).optional();
    }

    private String write(Object o) {
        try { return json.writeValueAsString(o); } catch (JsonProcessingException e) { throw new IllegalStateException(e); }
    }

    private TransferResponse read(String body) {
        try { return json.readValue(body, TransferResponse.class); } catch (JsonProcessingException e) { throw new IllegalStateException(e); }
    }

    private static String sha256(String s) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static void sleepQuietly(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }
}
