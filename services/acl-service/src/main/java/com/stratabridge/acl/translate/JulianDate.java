package com.stratabridge.acl.translate;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.time.ZoneOffset;

/** Legacy "Julian" dates are ordinal dates packed as YYYYDDD, e.g. 2026352 = day 352 of 2026. */
public final class JulianDate {
    private JulianDate() {}

    /** @return midnight UTC of the date, e.g. {@code 2026352 -> 2026-12-18T00:00:00Z} */
    public static String toIso(String yyyyddd) {
        if (yyyyddd == null || !yyyyddd.matches("\\d{7}")) {
            throw new TranslationException("Invalid Julian date '" + yyyyddd + "' (expected YYYYDDD)");
        }
        int year = Integer.parseInt(yyyyddd.substring(0, 4));
        int day = Integer.parseInt(yyyyddd.substring(4));
        try {
            return LocalDate.ofYearDay(year, day).atStartOfDay().toInstant(ZoneOffset.UTC).toString();
        } catch (DateTimeException e) {
            throw new TranslationException("Invalid Julian date '" + yyyyddd + "': " + e.getMessage(), e);
        }
    }
}
