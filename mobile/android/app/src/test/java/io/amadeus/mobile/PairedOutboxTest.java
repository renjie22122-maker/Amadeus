package io.amadeus.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class PairedOutboxTest {
  @Test
  public void validatesGatewayLimitsBeforePersisting() {
    assertNull(PairedOutbox.validation("x".repeat(10000), 4));
    assertNotNull(PairedOutbox.validation("x".repeat(10001), 0));
    assertNotNull(PairedOutbox.validation("x", 5));
    assertNotNull(PairedOutbox.validation("😀".repeat(5001), 0));
  }

  @Test
  public void reservationsDoNotCrossConversationsDevicesOrPairings() {
    String key = PairedOutbox.key("https://one", "credential", "chat");
    assertNotEquals(key, PairedOutbox.key("https://one", "credential", "other"));
    assertNotEquals(key, PairedOutbox.key("https://two", "credential", "chat"));
    assertNotEquals(key, PairedOutbox.key("https://one", "new", "chat"));
    assertFalse(key.contains("credential"));
    assertTrue(PairedOutbox.mayRetry(key, key, "missing"));
    assertFalse(PairedOutbox.mayRetry(key, "other", "missing"));
    assertFalse(PairedOutbox.mayRetry("pending", "pending", "missing"));
    for (String status : new String[] {"accepted", "dispatching", "needs_attention", ""})
      assertFalse(PairedOutbox.mayRetry(key, key, status));
  }

  @Test
  public void onlyProvenRejectionsReleaseTheDraftAutomatically() {
    assertTrue(PairedOutbox.rejected(400, "INVALID_REQUEST"));
    assertTrue(PairedOutbox.rejected(409, "BUSY"));
    assertFalse(PairedOutbox.rejected(409, "REPLAY"));
    assertFalse(PairedOutbox.rejected(408, "TIMEOUT"));
    assertFalse(PairedOutbox.rejected(503, "DELIVERY_UNKNOWN"));
    assertTrue(PairedOutbox.sameDraft("  sent ", "sent"));
    assertFalse(PairedOutbox.sameDraft("new text", "sent"));
  }
}
