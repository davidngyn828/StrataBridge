package com.stratabridge.acl.sink;

/** modern-ledger permanently rejected the event (4xx). Not retryable: goes to the DLQ. */
public class LedgerRejectedException extends RuntimeException {
    public LedgerRejectedException(String message) { super(message); }
}
