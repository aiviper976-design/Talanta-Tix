import { describe, expect, it, vi } from "vitest";
import { PayHeroPaymentAdapter, PAYHERO_DISABLED_MESSAGE, createPayHeroPaymentAdapterFromEnv } from "./payhero";

const baseConfig = {
  enabled: true,
  baseUrl: "https://payhero.test",
  apiUsername: "api-user",
  apiPassword: "api-pass",
  channelId: "133",
  callbackUrl: "https://merchant.test/api/payhero/callback",
};

function response(body: unknown, status = 201) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("PayHeroPaymentAdapter", () => {
  it("returns disabled until all required settings exist", async () => {
    const result = await new PayHeroPaymentAdapter({ enabled: true }).initiate({ phoneNumber: "0712345678", amountMinor: 10000, currency: "KES", idempotencyKey: "order-1" });
    expect(result).toEqual({ enabled: false, status: "disabled", message: PAYHERO_DISABLED_MESSAGE });
  });

  it("initiates an M-Pesa STK Push with Basic authentication", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ success: true, status: "QUEUED", reference: "PH-123", CheckoutRequestID: "ws_CO_123" }));
    const adapter = new PayHeroPaymentAdapter({ ...baseConfig, fetchImpl });
    const result = await adapter.initiate({ phoneNumber: "+254 712 345 678", amountMinor: 350000, currency: "KES", idempotencyKey: "TT-ORDER-123" });
    expect(result).toEqual({ enabled: true, status: "initiated", providerRequestId: "PH-123", checkoutRequestId: "ws_CO_123" });
    expect(fetchImpl).toHaveBeenCalledWith("https://payhero.test/api/v2/payments", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Basic ${Buffer.from("api-user:api-pass").toString("base64")}` }),
      body: JSON.stringify({ amount: 3500, phone_number: "254712345678", channel_id: 133, provider: "m-pesa", external_reference: "TT-ORDER-123", callback_url: baseConfig.callbackUrl }),
    }));
  });

  it("reconciles a successful callback using amount, phone, receipt, and status", () => {
    const adapter = new PayHeroPaymentAdapter(baseConfig);
    const result = adapter.reconcileCallback({ response: {
      Amount: 3500,
      CheckoutRequestID: "ws_CO_123",
      ExternalReference: "TT-ORDER-123",
      MpesaReceiptNumber: "RCP123",
      Phone: "+254712345678",
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      Status: "Success",
    } }, { providerRequestId: "PH-123", amountMinor: 350000, currency: "KES", phoneNumber: "0712345678" });
    expect(result).toMatchObject({ accepted: true, providerRequestId: "PH-123", providerTransactionId: "RCP123", status: "paid", amountMinor: 350000, checkoutRequestId: "ws_CO_123" });
  });

  it("rejects a paid callback with a mismatched amount or phone", () => {
    const adapter = new PayHeroPaymentAdapter(baseConfig);
    const result = adapter.reconcileCallback({ response: { Amount: 1, Phone: "254700000000", Status: "Success", ResultCode: 0 } }, { providerRequestId: "PH-123", amountMinor: 350000, currency: "KES", phoneNumber: "0712345678" });
    expect(result).toEqual({ accepted: false, reason: "Successful PayHero callback amount or phone does not match the expected payment." });
  });

  it("builds configuration from Render environment variables", () => {
    const adapter = createPayHeroPaymentAdapterFromEnv({ PAYHERO_API_USERNAME: "u", PAYHERO_API_PASSWORD: "p", PAYHERO_CHANNEL_ID: "133", PAYHERO_CALLBACK_URL: baseConfig.callbackUrl });
    expect(adapter.isConfigured()).toBe(true);
  });
});
