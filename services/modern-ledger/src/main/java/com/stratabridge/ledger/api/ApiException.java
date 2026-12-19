package com.stratabridge.ledger.api;

import org.springframework.http.HttpStatus;

/** Business/API failure that maps 1:1 to an RFC 7807 problem response. */
public class ApiException extends RuntimeException {
    private final HttpStatus status;
    private final String code;

    public ApiException(HttpStatus status, String code, String detail) {
        super(detail);
        this.status = status;
        this.code = code;
    }

    public HttpStatus status() { return status; }
    public String code() { return code; }
}
