package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.net.*;
import javax.net.ssl.SSLHandshakeException;
import org.json.JSONObject;
import org.junit.Test;

public class GatewayProbeTest {
  static final String URL = "https://test.example:8443";

  @Test
  public void validChallenge() {
    assertEquals(
        GatewayProbe.OK,
        GatewayProbe.check(
            URL + "/",
            (base, path) -> {
              assertEquals(URL, base);
              assertEquals("/v1/conversations", path);
              throw new AgentClient.HttpFailure(401, new JSONObject().put("code", "AUTH"));
            }));
  }

  @Test
  public void noRequestToLocalOrMalformed() {
    for (String s :
        new String[] {
          "http://localhost:8810",
          "https://127.0.0.1:8821",
          "https://[::1]",
          URL + "/ui",
          URL + "?code=secret",
          "https://user:secret@example.com"
        }) {
      String result = GatewayProbe.check(s, (a, b) -> fail("Not a gateway"));
      assertNotEquals(GatewayProbe.OK, result);
      assertFalse(result.contains("secret"));
    }
  }

  @Test
  public void mismatchNeverLooksPairedOrEchoesServer() throws Exception {
    assertNotEquals(GatewayProbe.OK, GatewayProbe.check(URL, (a, b) -> {}));
    for (Exception ex :
        new Exception[] {
          new AgentClient.HttpFailure(401, new JSONObject().put("code", "OTHER")),
          new UnknownHostException("secret"),
          new SSLHandshakeException("secret"),
          new SocketTimeoutException("secret"),
          new AgentClient.HttpFailure(502, new JSONObject().put("error", "secret"))
        }) {
      String result =
          GatewayProbe.check(
              URL,
              (a, b) -> {
                throw ex;
              });
      assertNotEquals(GatewayProbe.OK, result);
      assertFalse(result.contains("secret"));
    }
  }
}
