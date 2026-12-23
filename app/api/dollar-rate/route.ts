import { NextResponse } from "next/server"

import { fetchLiveDollarRate } from "@/lib/dollar-rate"

// La cotizacion tiene que consultarse en cada pedido. Antes la ruta quedaba
// pre-generada en el build y devolvia siempre el valor de ese momento.
// El CDN igual la guarda 60 segundos por el header Cache-Control.
export const dynamic = "force-dynamic"
export const revalidate = 0
const PUBLIC_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300"

export async function GET() {
  try {
    const rate = await fetchLiveDollarRate()

    if (rate) {
      const response = NextResponse.json(rate)
      response.headers.set("Cache-Control", PUBLIC_CACHE_CONTROL)
      return response
    }

    return NextResponse.json({ error: "No se pudo obtener la cotizacion de ninguna fuente" }, { status: 503 })
  } catch (error) {
    console.error("Dollar rate API error:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}
