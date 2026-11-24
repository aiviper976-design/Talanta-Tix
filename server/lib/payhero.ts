import { normalizePhone } from "./daraja";

export type PayHeroPaymentRequest = {
  phoneNumber: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
};

export type PayHeroPaymentResult =
  | { enabled: false; status: "disabled"; message: string }
  | { enabled: true; status: "initiated"; providerRequestId: string; checkoutRequestId?: string };

export type PayHeroCallbackResult =
  | { accepted: false; reason: string }
  | {
      accepted: true;
      providerRequestId: string;
      providerTransactionId?: string;
      status: "paid" | "failed";
      amountMinor: number;
      currency: "KES";
      phoneNumber?: string;
      resultCode?: number;
      resultDescription?: string;
      checkoutRequestId?: string;
    };

type PayHeroConfig = {
  enabled?: boolean;
  baseUrl?: string;
  apiUsername?: string;
  apiPassword?: string;
  channelId?: string;
  callbackUrl?: string;
  fetchImpl?: typeof fetch;
};

type InitiationResponse = { success?: boolean; status?: string; reference?: string; CheckoutRequestID?: string; message?: string; error?: string };
type CallbackResponse = {
  Amount?: unknown;
  CheckoutRequestID?: unknown;
  ExternalReference?: unknown;
  MpesaReceiptNumber?: unknown;
  Phone?: unknown;
  ResultCode?: unknown;
  ResultDesc?: unknown;
  Status?: unknown;
};

export const DEFAULT_PAYHERO_BASE_URL = "https://backend.payhero.co.ke";
export const PAYHERO_DISABLED_MESSAGE = "PayHero payments are disabled until the API username, password, channel ID, and callback URL are configured.";

async function readJson<T>(response: Response, operation: string): Promise<T> {
  const raw = await response.text();
  if (!raw.trim()) throw new Error(`${operation} returned an empty response (HTTP ${response.status}).`);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${operation} returned a non-JSON response (HTTP ${response.status}).`);
  }
}

export class PayHeroPaymentAdapter {
  private readonly config: Required<Pick<PayHeroConfig, "enabled" | "baseUrl" | "fetchImpl">> & Omit<PayHeroConfig, "enabled" | "baseUrl" | "fetchImpl">;

  constructor(config: PayHeroConfig = {}) {
    this.config = {
      enabled: config.enabled ?? Boolean(config.apiUsername && config.apiPassword && config.channelId && config.callbackUrl),
      baseUrl: config.baseUrl ?? DEFAULT_PAYHERO_BASE_URL,
      fetchImpl: config.fetchImpl ?? fetch,
      apiUsername: config.apiUsername,
      apiPassword: config.apiPassword,
      channelId: config.channelId,
      callbackUrl: config.callbackUrl,
    };
  }

  isConfigured(): boolean {
    return Boolean(this.config.enabled && this.config.apiUsername && this.config.apiPassword && this.config.channelId && /^\d+$/.test(this.config.channelId) && this.config.callbackUrl);
  }

  async initiate(request: PayHeroPaymentRequest): Promise<PayHeroPaymentResult> {
    if (!this.isConfigured()) return { enabled: false, status: "disabled", message: PAYHERO_DISABLED_MESSAGE };
    if (request.currency.toUpperCase() !== "KES") throw new Error("PayHero payments require KES.");
    if (!Number.isInteger(request.amountMinor) || request.amountMinor % 100 !== 0 || request.amountMinor <= 0) throw new Error("PayHero amount must be a positive whole KSh amount.");

    const phoneNumber = normalizePhone(request.phoneNumber);
    const basic = Buffer.from(`${this.config.apiUsername}:${this.config.apiPassword}`).toString("base64");
    const response = await this.config.fetchImpl(`${this.config.baseUrl}/api/v2/payments`, {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        amount: Math.round(request.amountMinor / 100),
        phone_number: phoneNumber,
        channel_id: Number(this.config.channelId),
        provider: "m-pesa",
        external_reference: request.idempotencyKey,
        callback_url: this.config.callbackUrl,
      }),
    });
    const body = await readJson<InitiationResponse>(response, "PayHero STK Push");
    if (!response.ok || body.success !== true || !body.reference) throw new Error(body.message || body.error || `PayHero STK Push failed with HTTP ${response.status}.`);
    return { enabled: true, status: "initiated", providerRequestId: body.reference, checkoutRequestId: body.CheckoutRequestID };
  }

  reconcileCallback(payload: unknown, expected: Pick<PayHeroPaymentRequest, "amountMinor" | "currency" | "phoneNumber"> & { providerRequestId?: string }): PayHeroCallbackResult {
    if (!payload || typeof payload !== "object") return { accepted: false, reason: "PayHero callback payload is not an object." };
    const response = (payload as { response?: CallbackResponse }).response;
    if (!response || typeof response !== "object") return { accepted: false, reason: "Missing PayHero response object." };
    if (expected.currency.toUpperCase() !== "KES") return { accepted: false, reason: "PayHero callbacks must use KES." };

    const statusText = String(response.Status ?? "").toLowerCase();
    const resultCode = response.ResultCode === undefined ? undefined : Number(response.ResultCode);
    const status = statusText === "success" || resultCode === 0 ? "paid" : statusText || resultCode !== undefined ? "failed" : null;
    if (!status) return { accepted: false, reason: "Missing PayHero payment status." };
    const phone = response.Phone === undefined ? undefined : normalizePhone(String(response.Phone));
    const amount = Number(response.Amount);
    if (status === "paid" && (amount !== Math.round(expected.amountMinor / 100) || phone !== normalizePhone(expected.phoneNumber))) {
      return { accepted: false, reason: "Successful PayHero callback amount or phone does not match the expected payment." };
    }
    const providerRequestId = expected.providerRequestId || String(response.CheckoutRequestID ?? response.ExternalReference ?? "");
    if (!providerRequestId) return { accepted: false, reason: "PayHero callback has no payment reference." };
    return {
      accepted: true,
      providerRequestId,
      providerTransactionId: response.MpesaReceiptNumber === undefined ? undefined : String(response.MpesaReceiptNumber),
      status,
      amountMinor: expected.amountMinor,
      currency: "KES",
      phoneNumber: phone,
      resultCode,
      resultDescription: response.ResultDesc === undefined ? undefined : String(response.ResultDesc),
      checkoutRequestId: response.CheckoutRequestID === undefined ? undefined : String(response.CheckoutRequestID),
    };
  }
}

export function createPayHeroPaymentAdapterFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch) {
  return new PayHeroPaymentAdapter({
    enabled: env.PAYHERO_ENABLED === undefined ? undefined : env.PAYHERO_ENABLED === "true",
    baseUrl: env.PAYHERO_BASE_URL ?? DEFAULT_PAYHERO_BASE_URL,
    apiUsername: env.PAYHERO_API_USERNAME,
    apiPassword: env.PAYHERO_API_PASSWORD,
    channelId: env.PAYHERO_CHANNEL_ID,
    callbackUrl: env.PAYHERO_CALLBACK_URL,
    fetchImpl,
  });
}

export const payHeroPaymentAdapter = createPayHeroPaymentAdapterFromEnv();
