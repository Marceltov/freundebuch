// Where clients look for the metadata of the issuer ${PUBLIC_URL}/api/auth (RFC 8414).
import { authServerRoute, metadataPreflight } from "@/backend";

export const dynamic = "force-dynamic";

export const GET = authServerRoute;
export const OPTIONS = metadataPreflight;
