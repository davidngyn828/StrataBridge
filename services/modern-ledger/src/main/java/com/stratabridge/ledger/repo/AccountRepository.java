package com.stratabridge.ledger.repo;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import com.stratabridge.ledger.api.Dtos.LedgerEntryResponse;

@Repository
public class AccountRepository {
    private static final String SELECT = """
            SELECT a.id, a.customer_id, a.balance_cents, a.overdraft_limit_cents, a.version, a.updated_at,
                   CASE WHEN a.closed THEN 'CLOSED' ELSE COALESCE(c.status, 'PENDING') END AS status
              FROM account a LEFT JOIN customer c ON c.id = a.customer_id
            """;

    private final JdbcClient jdbc;

    public AccountRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<AccountRow> find(String id) {
        return jdbc.sql(SELECT + " WHERE a.id = :id").param("id", id)
                .query((rs, i) -> new AccountRow(
                        rs.getString("id"), rs.getString("customer_id"), rs.getString("status"),
                        rs.getLong("balance_cents"), rs.getLong("overdraft_limit_cents"), rs.getLong("version"),
                        rs.getObject("updated_at", OffsetDateTime.class).toInstant()))
                .optional();
    }

    /** Optimistic update: returns 0 rows when another writer bumped the version first. */
    public int updateBalanceIfVersion(String id, long newBalance, long expectedVersion) {
        return jdbc.sql("""
                UPDATE account SET balance_cents = :b, version = version + 1, updated_at = now()
                 WHERE id = :id AND version = :v
                """).param("b", newBalance).param("id", id).param("v", expectedVersion).update();
    }

    /** Pessimistic row lock for event application. Empty when the account does not exist. */
    public Optional<Long> lockBalance(String id) {
        return jdbc.sql("SELECT balance_cents FROM account WHERE id = :id FOR UPDATE")
                .param("id", id).query(Long.class).optional();
    }

    public void setBalance(String id, long balance) {
        jdbc.sql("UPDATE account SET balance_cents = :b, version = version + 1, updated_at = now() WHERE id = :id")
                .param("b", balance).param("id", id).update();
    }

    public boolean insertIfAbsent(String id, String customerId, long balance, long overdraftLimit) {
        return jdbc.sql("""
                INSERT INTO account (id, customer_id, balance_cents, overdraft_limit_cents)
                VALUES (:id, :c, :b, :o) ON CONFLICT (id) DO NOTHING
                """).param("id", id).param("c", customerId).param("b", balance).param("o", overdraftLimit)
                .update() == 1;
    }

    public int setOverdraftLimit(String id, long limit) {
        return jdbc.sql("UPDATE account SET overdraft_limit_cents = :o, version = version + 1, updated_at = now() WHERE id = :id")
                .param("o", limit).param("id", id).update();
    }

    public int close(String id) {
        return jdbc.sql("UPDATE account SET closed = TRUE, version = version + 1, updated_at = now() WHERE id = :id")
                .param("id", id).update();
    }

    public void upsertCustomer(String id, String name, String status, java.time.Instant createdAt) {
        jdbc.sql("""
                INSERT INTO customer (id, name, status, created_at) VALUES (:id, :n, :s, :c)
                ON CONFLICT (id) DO UPDATE SET name = :n, status = :s, updated_at = now()
                """).param("id", id).param("n", name).param("s", status)
                .param("c", OffsetDateTime.ofInstant(createdAt, java.time.ZoneOffset.UTC)).update();
    }

    // ---- ledger journal ----

    public boolean entryExists(String eventId) {
        return jdbc.sql("SELECT EXISTS (SELECT 1 FROM ledger_entry WHERE event_id = :e)")
                .param("e", eventId).query(Boolean.class).single();
    }

    public void insertEntry(String eventId, String accountId, String txnId, String direction, long amountCents,
                            long balanceAfter, String source, String counterparty) {
        jdbc.sql("""
                INSERT INTO ledger_entry (id, event_id, account_id, txn_id, direction, amount_cents,
                                          balance_after_cents, source, counterparty_account_id)
                VALUES (:id, :e, :a, :t, :d, :amt, :bal, :s, :cp)
                """).param("id", UUID.randomUUID()).param("e", eventId).param("a", accountId).param("t", txnId)
                .param("d", direction).param("amt", amountCents).param("bal", balanceAfter).param("s", source)
                .param("cp", counterparty).update();
    }

    public List<LedgerEntryResponse> entries(String accountId, int limit) {
        return jdbc.sql("""
                SELECT id, txn_id, direction, amount_cents, balance_after_cents, source, counterparty_account_id, created_at
                  FROM ledger_entry WHERE account_id = :a ORDER BY created_at DESC, id LIMIT :l
                """).param("a", accountId).param("l", limit)
                .query((rs, i) -> new LedgerEntryResponse(
                        rs.getString("id"), rs.getString("txn_id"), rs.getString("direction"),
                        rs.getLong("amount_cents"), rs.getLong("balance_after_cents"), rs.getString("source"),
                        rs.getString("counterparty_account_id"),
                        rs.getObject("created_at", OffsetDateTime.class).toInstant()))
                .list();
    }
}
