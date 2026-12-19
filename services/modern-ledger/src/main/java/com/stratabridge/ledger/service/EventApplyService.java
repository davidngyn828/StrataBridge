package com.stratabridge.ledger.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.stratabridge.ledger.api.ApiException;
import com.stratabridge.ledger.repo.AccountRepository;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.time.format.DateTimeParseException;

/**
 * Applies CloudEvents produced by the ACL (translated legacy changes). Every event is idempotent:
 * ledger-affecting events are deduplicated on the CloudEvent id via ledger_entry.event_id; the rest
 * are naturally idempotent upserts. Legacy-sourced entries are mirrors (single-sided, source=LEGACY).
 */
@Service
public class EventApplyService {
    public enum Result { APPLIED, DUPLICATE }

    private static final String P = "com.stratabridge.";

    private final AccountRepository accounts;

    public EventApplyService(AccountRepository accounts) {
        this.accounts = accounts;
    }

    @Transactional
    public Result apply(String eventId, String type, JsonNode data) {
        if (eventId == null || eventId.isBlank() || type == null || data == null || !data.isObject()) {
            throw bad("CloudEvent requires id, type and object data");
        }
        return switch (type) {
            case P + "customer.synced.v1" -> customerSynced(data);
            case P + "account.opened.v1" -> accountOpened(eventId, data);
            case P + "account.credited.v1" -> movement(eventId, data, "CREDIT");
            case P + "account.debited.v1" -> movement(eventId, data, "DEBIT");
            case P + "account.overdraft-limit-changed.v1" -> limitChanged(data);
            case P + "account.closed.v1" -> closed(data);
            default -> throw bad("Unsupported event type " + type);
        };
    }

    private Result customerSynced(JsonNode d) {
        String status = text(d, "status");
        if (!status.equals("ACTIVE") && !status.equals("INACTIVE") && !status.equals("FROZEN")) {
            throw bad("Unknown customer status " + status);
        }
        Instant createdAt;
        try { createdAt = Instant.parse(text(d, "createdAt")); }
        catch (DateTimeParseException e) { throw bad("createdAt must be ISO-8601"); }
        accounts.upsertCustomer(text(d, "customerId"), text(d, "name"), status, createdAt);
        return Result.APPLIED;
    }

    private Result accountOpened(String eventId, JsonNode d) {
        String id = text(d, "accountId");
        long balance = num(d, "balanceCents");
        boolean inserted = accounts.insertIfAbsent(id, text(d, "customerId"), balance, num(d, "overdraftLimitCents"));
        if (!inserted) return Result.DUPLICATE;
        if (balance != 0) {
            accounts.insertEntry(eventId, id, "OPENING", balance > 0 ? "CREDIT" : "DEBIT", Math.abs(balance), balance, "LEGACY", null);
        }
        return Result.APPLIED;
    }

    private Result movement(String eventId, JsonNode d, String direction) {
        if (accounts.entryExists(eventId)) return Result.DUPLICATE;
        String id = text(d, "accountId");
        long amount = num(d, "amountCents");
        if (amount <= 0) throw bad("amountCents must be positive");
        long current = accounts.lockBalance(id)
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + id + " not found"));
        long next = direction.equals("CREDIT") ? current + amount : current - amount;
        accounts.setBalance(id, next);
        accounts.insertEntry(eventId, id, text(d, "legacyTxnId"), direction, amount, next, "LEGACY", null);
        return Result.APPLIED;
    }

    private Result limitChanged(JsonNode d) {
        String id = text(d, "accountId");
        if (accounts.setOverdraftLimit(id, num(d, "overdraftLimitCents")) == 0) {
            throw new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + id + " not found");
        }
        return Result.APPLIED;
    }

    private Result closed(JsonNode d) {
        String id = text(d, "accountId");
        if (accounts.close(id) == 0) {
            throw new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + id + " not found");
        }
        return Result.APPLIED;
    }

    private static String text(JsonNode d, String field) {
        JsonNode n = d.get(field);
        if (n == null || !n.isTextual() || n.asText().isBlank()) throw bad("data." + field + " is required");
        return n.asText();
    }

    private static long num(JsonNode d, String field) {
        JsonNode n = d.get(field);
        if (n == null || !n.isIntegralNumber()) throw bad("data." + field + " must be an integer");
        return n.asLong();
    }

    private static ApiException bad(String detail) {
        return new ApiException(HttpStatus.BAD_REQUEST, "invalid-event", detail);
    }
}
