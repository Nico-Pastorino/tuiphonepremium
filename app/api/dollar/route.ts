// La configuracion de la ruta tiene que declararse aca: Next no la toma si se re-exporta.
export const dynamic = "force-dynamic"
export const revalidate = 0

export { GET } from "@/app/api/dollar-rate/route"
