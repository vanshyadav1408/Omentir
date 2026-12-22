import { describe, expect, test } from "bun:test";
import { isPrivateOrReservedIp, validatePublicWebsiteUrl } from "./website-url-safety";

// Any signed-in user can have the server fetch a website. An address that
// leads back inside our own network must be refused in every spelling, or the
// preview becomes a way to read internal services.
describe("website address guard", () => {
  test("refuses internal IPv4 addresses, up to the edges of each range", () => {
    for (const address of [
      "0.0.0.0", "10.1.2.3", "100.64.0.0", "100.127.255.255", "127.0.0.1", "169.254.169.254",
      "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.168.1.1", "198.18.0.1",
      "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    ]) {
      expect(isPrivateOrReservedIp(address), address).toBe(true);
    }
  });

  test("refuses internal IPv6 addresses and an internal IPv4 address hidden in IPv6", () => {
    for (const address of [
      "::", "::1", "fc00::1", "fd12::1", "fe80::1", "fe80::1%eth0", "ff02::1", "2001:db8::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:A9FE:A9FE", "::7f00:1",
      "64:ff9b::7f00:1", "64:ff9b::169.254.169.254", "64:ff9b::6440:1", "64:ff9b:1::1",
      "2002:7f00:1::", "2001:0:1::1",
    ]) {
      expect(isPrivateOrReservedIp(address), address).toBe(true);
    }
  });

  test("lets real websites through, including the neighbours of a blocked range", () => {
    for (const address of [
      "8.8.8.8", "100.63.255.255", "100.128.0.0", "172.15.0.1", "172.32.0.1", "192.0.1.1", "198.20.0.1",
      "223.255.255.255", "2606:4700::6810:84e5", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8",
    ]) {
      expect(isPrivateOrReservedIp(address), address).toBe(false);
    }
  });

  test("anything that is not an address is refused", () => {
    for (const address of ["", "localhost", "10.0.0", "1.2.3.4.5"]) expect(isPrivateOrReservedIp(address), address).toBe(true);
  });

  test("a URL that names an internal address directly is refused, in brackets too", () => {
    for (const url of ["http://127.0.0.1/", "http://2130706433/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fd00::1]:8080/", "http://localhost./"]) {
      expect(() => validatePublicWebsiteUrl(new URL(url)), url).toThrow("Private network addresses are not supported.");
    }
    for (const url of ["https://omentir.com/", "http://[2606:4700::6810:84e5]/"]) expect(() => validatePublicWebsiteUrl(new URL(url)), url).not.toThrow();
  });
});
