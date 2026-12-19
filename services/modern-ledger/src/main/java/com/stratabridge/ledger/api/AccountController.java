package com.stratabridge.ledger.api;

import com.stratabridge.ledger.api.Dtos.AccountResponse;
import com.stratabridge.ledger.api.Dtos.LedgerEntryResponse;
import com.stratabridge.ledger.repo.AccountRepository;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/v1/accounts")
public class AccountController {
    private final AccountRepository accounts;

    public AccountController(AccountRepository accounts) {
        this.accounts = accounts;
    }

    @GetMapping("/{id}")
    public AccountResponse get(@PathVariable String id) {
        return accounts.find(id)
                .map(a -> new AccountResponse(a.id(), a.customerId(), a.status(), "USD", a.balanceCents(),
                        a.overdraftLimitCents(), a.balanceCents() + a.overdraftLimitCents(), a.version(), a.updatedAt()))
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + id + " not found"));
    }

    @GetMapping("/{id}/entries")
    public List<LedgerEntryResponse> entries(@PathVariable String id,
                                             @RequestParam(defaultValue = "50") int limit) {
        if (accounts.find(id).isEmpty()) {
            throw new ApiException(HttpStatus.NOT_FOUND, "account-not-found", "Account " + id + " not found");
        }
        return accounts.entries(id, Math.max(1, Math.min(limit, 500)));
    }
}
