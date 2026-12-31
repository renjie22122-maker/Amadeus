package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.util.UUID;
import org.json.*;
import org.junit.Test;

public class PairScopeTest {
  private static final String ORIGIN = "https://example.test:9443";
  private static final String DEVICE = UUID.randomUUID().toString();

  @Test
  public void newCredentialsCannotReuseOldReceiptsEvenForSameOrigin() {
    PairScope first = new PairScope(ORIGIN, "cipher", "iv", DEVICE, "selection");
    assertEquals(
        first.journal(), new PairScope(ORIGIN, "cipher", "iv", DEVICE, "selection").journal());
    for (PairScope other :
        new PairScope[] {
          new PairScope(ORIGIN, "new-cipher", "iv", DEVICE, "selection"),
          new PairScope(ORIGIN, "cipher", "new-iv", DEVICE, "selection"),
          new PairScope(ORIGIN, "cipher", "iv", UUID.randomUUID().toString(), "selection"),
          new PairScope("https://other.test", "cipher", "iv", DEVICE, "selection")
        }) {
      assertNotEquals(first.journal(), other.journal());
      assertNotEquals(first.session(), other.session());
      assertFalse(first.same(other));
    }
    assertFalse(first.journal().contains("cipher"));
    assertFalse(first.journal().contains("example"));
  }

  @Test
  public void returnToSamePairResumesReceiptsButNotActiveSession() {
    PairScope first = new PairScope(ORIGIN, "cipher", "iv", DEVICE, "a");
    PairScope returned = new PairScope(ORIGIN, "cipher", "iv", DEVICE, "b");
    assertFalse(first.same(returned));
    assertNotEquals(first.session(), returned.session());
    assertEquals(first.journal(), returned.journal());
  }

  @Test
  public void onlyClaimedCommandsForThisDeviceAndCanonicalIdsAreAccepted() throws Exception {
    PairScope scope = new PairScope(ORIGIN, "cipher", "iv", DEVICE, "a");
    JSONObject command =
        new JSONObject()
            .put("deviceId", DEVICE)
            .put("status", "claimed")
            .put("id", UUID.randomUUID().toString());
    assertTrue(scope.owns(command));
    assertFalse(scope.owns(command.put("status", "queued")));
    assertFalse(
        scope.owns(command.put("status", "claimed").put("deviceId", UUID.randomUUID().toString())));
    assertFalse(scope.owns(command.put("deviceId", DEVICE).put("id", "../other")));
    assertFalse(PairScope.validId(null));
  }

  @Test
  public void expiryLocalControlAndRemovedPermissionPreventDispatch() throws Exception {
    JSONObject command =
        new JSONObject()
            .put("capability", "screen.read")
            .put("args", new JSONObject())
            .put("expiresAt", 1000);
    JSONArray granted = new JSONArray().put("screen.read").put("sensor.read");
    assertTrue(PairScope.available(command, granted, false, 999));
    assertFalse(PairScope.available(command, granted, false, 1000));
    assertFalse(PairScope.available(command, granted, true, 999));
    assertFalse(PairScope.available(command, new JSONArray(), false, 999));
    assertTrue(PairScope.available(command.put("capability", "sensor.read"), granted, true, 999));
    assertFalse(PairScope.available(command.put("args", 12), granted, false, 999));
  }

  @Test
  public void onlyPermanentReceiptRejectionsShouldLeaveQueue() {
    for (int status : new int[] {400, 404, 409, 413, 422})
      assertTrue(PairScope.receiptRejected(status));
    for (int status : new int[] {401, 403, 408, 425, 429, 500, 503})
      assertFalse(PairScope.receiptRejected(status));
  }

  @Test
  public void boundedBackoffResetsOnSuccessfulPoll() {
    assertEquals(5, PairScope.pollSeconds(0));
    assertEquals(10, PairScope.pollSeconds(1));
    assertEquals(20, PairScope.pollSeconds(2));
    assertEquals(90, PairScope.pollSeconds(Integer.MAX_VALUE));
  }
}
