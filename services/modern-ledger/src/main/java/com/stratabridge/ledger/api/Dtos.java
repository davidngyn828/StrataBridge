package com.stratabridge.ledger.api;

import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;

import java.time.Instant;

public final class Dtos {
    private Dtos() {}

    public record TransferRequest(
            @NotBlank @Pattern(regexp = "[A-Z0-9]{1,12}") String fromAccountId,
            @NotBlank @Pattern(regexp = "[A-Z0-9]{1,12}") String toAccountId,
            @Min(1) long amountCents) {}

    public record TransferResponse(
            String transferId,
            String status,
            String fromAccountId,
            String toAccountId,
            long amountCents,
            long fromBalanceCents,
            long toBalanceCents,
            Instant createdAt) {}

    public record AccountResponse(
            String id,
            String customerId,
            String status,
            String currency,
            long balanceCents,
            long overdraftLimitCents,
            long availableCents,
            long version,
            Instant updatedAt) {}

    public record LedgerEntryResponse(
            String id,
            String txnId,
            String direction,
            long amountCents,
            long balanceAfterCents,
            String source,
            String counterpartyAccountId,
            Instant createdAt) {}
}
