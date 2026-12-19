package com.stratabridge.ledger.repo;

import java.time.Instant;

/** status is derived: CLOSED, the owning customer's status, or PENDING when the customer is not yet synced. */
public record AccountRow(
        String id,
        String customerId,
        String status,
        long balanceCents,
        long overdraftLimitCents,
        long version,
        Instant updatedAt) {}
