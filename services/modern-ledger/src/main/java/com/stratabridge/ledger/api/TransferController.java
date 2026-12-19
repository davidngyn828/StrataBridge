package com.stratabridge.ledger.api;

import com.stratabridge.ledger.api.Dtos.TransferRequest;
import com.stratabridge.ledger.api.Dtos.TransferResponse;
import com.stratabridge.ledger.service.TransferService;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/transfers")
public class TransferController {
    private final TransferService transfers;

    public TransferController(TransferService transfers) {
        this.transfers = transfers;
    }

    @PostMapping
    public ResponseEntity<TransferResponse> create(@RequestHeader("Idempotency-Key") String key,
                                                   @Valid @RequestBody TransferRequest request) {
        TransferService.Outcome out = transfers.transfer(key, request);
        // A replay returns the originally stored response with 200 + marker header; first execution is 201.
        return ResponseEntity.status(out.replayed() ? HttpStatus.OK : HttpStatus.CREATED)
                .header("Idempotent-Replayed", String.valueOf(out.replayed()))
                .body(out.response());
    }
}
