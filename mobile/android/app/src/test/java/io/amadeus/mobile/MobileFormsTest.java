package io.amadeus.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class MobileFormsTest {
  @Test
  public void pairOnlyToHttpsOrigin() {
    assertEquals(
        "https://pc.example:8443", MobileForms.endpoint(" https://pc.example:8443/ ", true));
    assertEquals(
        "https://provider.example/v1", MobileForms.endpoint("https://provider.example/v1/", false));
    reject("https://pc.example/v1", true);
    for (String s :
        new String[] {
          "http://pc.example", "https://secret@pc.example", "https://pc.example?token=secret",
          "https://pc.example#secret", "https://pc.example:0", "https://pc.example:90000",
          "https://pc.example:", "https://bad secret.example", "https://"
        }) {
      reject(s, true);
      reject(s, false);
    }
  }

  private static void reject(String raw, boolean gateway) {
    try {
      MobileForms.endpoint(raw, gateway);
      fail("Unexpectedly accepted URL");
    } catch (IllegalArgumentException e) {
      assertFalse(e.getMessage().contains("secret"));
    }
  }

  @Test
  public void pairingAndNumericBounds() {
    assertTrue(MobileForms.pairingCode(" 0123456789abcdef_-0123456789ABCD "));
    assertFalse(MobileForms.pairingCode("01234567890123456789012345678"));
    assertFalse(MobileForms.pairingCode("0123456789 abcdef_-0123456789ABCD"));
    assertEquals(1, MobileForms.number("1", 10));
    assertEquals(10, MobileForms.number(" 10 ", 10));
    for (String input : new String[] {"0", "-1", "11", "1.25", "", "84444444444444"}) {
      try {
        MobileForms.number(input, 10);
        fail(input);
      } catch (IllegalArgumentException expected) {
        assertTrue(expected.getMessage().contains("10"));
      }
    }
  }

  @Test
  public void safeDisplayNamesAndSearch() {
    assertEquals("attachment.bin", MobileForms.attachmentName(null));
    assertEquals("attachment.bin", MobileForms.attachmentName(".."));
    assertEquals("a_b_c_d_e.png", MobileForms.attachmentName("a/b\\c\"d\ne.png"));
    String prefix = new String(new char[115]).replace('\0', 'a');
    assertEquals(prefix + ".png", MobileForms.attachmentName(prefix + "🎞extra.png"));
    assertTrue(MobileForms.contains("设备 MCP 与设置", "mcp 设"));
    assertFalse(MobileForms.contains("工具与设置", " MCP "));
  }
}
