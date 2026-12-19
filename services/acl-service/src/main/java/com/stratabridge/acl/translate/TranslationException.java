package com.stratabridge.acl.translate;

/** The legacy record cannot be translated. Retrying will not help: route to the DLQ. */
public class TranslationException extends RuntimeException {
    public TranslationException(String message) { super(message); }
    public TranslationException(String message, Throwable cause) { super(message, cause); }
}
