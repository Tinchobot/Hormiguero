// =====================================
// Lector del Excel de Visa Santander (Online Banking).
//
// Hay dos archivos parecidos, y se distinguen por el título de la hoja:
//   - "Movimientos del resumen": un resumen cerrado. Se lee igual que el PDF
//     y devuelve { documento, movimientos, validacion }.
//   - "Últimos consumos": el período en curso, sin resumen cerrado. No se
//     importa; devuelve { adelanto: true, ... } para avisar al usuario.
//
// Los montos vienen como texto ("$20.990,00", "U$S6,42", "$-401.283,81").
// Devuelve el mismo formato que lectorVisaSantander.leerLineas, así
// aGastos, la validación y la pantalla de importación son las mismas.
// Necesita que visa-santander.js esté cargado antes.
// =====================================

(function (H) {

    const RE_PESOS = /^\$\s*(-?)\s*([\d.]+,\d{2})$/;
    const RE_DOLARES = /^U\$S\s*(-?)\s*([\d.]+,\d{2})$/;
    const RE_FECHA = /^(\d{2})\/(\d{2})\/(\d{4})$/;
    const RE_CUOTA = /^(\d+)\s*(?:de|\/)\s*(\d+)$/;
    const RE_TARJETA = /^Tarjeta de .*terminada en (\d{4})/i;

    function texto(celda) {
        return celda == null ? "" : String(celda).trim();
    }

    function numero(t) {
        return Number(t.replace(/\./g, "").replace(",", "."));
    }

    // "$-401.283,81" → { moneda: "ARS", valor: -401283.81 }
    function monto(celda) {
        const t = texto(celda);
        let m = RE_PESOS.exec(t);
        if (m) return { moneda: "ARS", valor: (m[1] ? -1 : 1) * numero(m[2]) };
        m = RE_DOLARES.exec(t);
        if (m) return { moneda: "USD", valor: (m[1] ? -1 : 1) * numero(m[2]) };
        return null;
    }

    // "09/12/2026" → "2026-12-09"
    function fecha(celda) {
        const m = RE_FECHA.exec(texto(celda));
        return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
    }

    function pares(celdas) {
        const total = { ARS: 0, USD: 0 };
        for (const c of celdas) {
            const m = monto(c);
            if (m) total[m.moneda] = m.valor;
        }
        return total;
    }

    // Primer valor que sigue a un rótulo en la fila de abajo, en la misma columna.
    function debajoDe(filas, i, rotulo) {
        const col = filas[i].findIndex(c => texto(c) === rotulo);
        return col >= 0 && filas[i + 1] ? filas[i + 1][col] : null;
    }

    function tituloDe(filas) {
        const fila = filas.find(f => f.some(c => texto(c)));
        return fila ? H.normalizar(texto(fila.find(c => texto(c)))) : "";
    }

    // Filas de la primera hoja que tenga forma de resumen Visa, o null.
    function hojaVisa(libro, XLSXlib) {
        for (const nombre of libro.SheetNames) {
            const filas = XLSXlib.utils.sheet_to_json(libro.Sheets[nombre], { header: 1, raw: true, defval: null });
            const titulo = tituloDe(filas);
            if (titulo === "movimientos del resumen") return { tipo: "resumen", filas };
            if (titulo === "ultimos consumos") return { tipo: "adelanto", filas };
        }
        return null;
    }

    function leerFechas(filas) {
        let cierre = null, vencimiento = null;
        filas.forEach((f, i) => {
            if (f.some(c => texto(c) === "Fecha de vencimiento")) {
                vencimiento = fecha(debajoDe(filas, i, "Fecha de vencimiento"));
                cierre = fecha(debajoDe(filas, i, "Fecha de cierre"));
            }
        });
        // Respaldo: "Vencimiento: dd/mm/aaaa" (primera aparición = resumen actual).
        if (!vencimiento) {
            for (const f of filas) for (const c of f) {
                const m = /^Vencimiento:\s*(\S+)/.exec(texto(c));
                if (m && !vencimiento) vencimiento = fecha(m[1]);
            }
        }
        if (!cierre) {
            for (const f of filas) for (const c of f) {
                const m = /^Cierre:\s*(\S+)/.exec(texto(c));
                if (m && !cierre) cierre = fecha(m[1]);
            }
        }
        return { cierre, vencimiento };
    }

    function leerFilas(filas) {
        const { cierre, vencimiento } = leerFechas(filas);
        if (!vencimiento) throw new Error("No encontré la fecha de vencimiento del resumen.");

        const doc = {
            tipo: "visa-santander",
            formato: "excel",
            cierre,
            vencimiento,
            cuenta: "",
            tarjetas: [],
            saldoAnterior: { ARS: 0, USD: 0 },
            tcPago: null,
            total: null,
            proximasCuotas: [],
        };

        const movimientos = [];
        let seccion = null;       // pago | tarjeta | impuestos
        let tarjeta = null;
        let ultimaFecha = null;

        filas.forEach((f, i) => {
            const primera = texto(f[0]);
            if (!f.some(c => texto(c))) return;

            if (primera === "Total a pagar") {
                doc.total = pares(filas[i + 1] || []);
                return;
            }
            if (primera === "Pago de tarjeta y devoluciones") { seccion = "pago"; return; }
            if (primera === "Otros conceptos") { seccion = "impuestos"; tarjeta = null; ultimaFecha = null; return; }
            if (primera.startsWith("Aviso importante")) { seccion = null; return; }

            const nueva = RE_TARJETA.exec(primera);
            if (nueva) {
                seccion = "tarjeta";
                tarjeta = { terminacion: nueva[1], subtotal: null };
                doc.tarjetas.push(tarjeta);
                ultimaFecha = null;
                return;
            }

            if (seccion === "pago") {
                const tc = /tc\s*([\d.]+,\d+)/.exec(texto(f[1]));
                if (tc) doc.tcPago = numero(tc[1]);
                return;
            }

            if (primera === "Fecha" || primera === "Descripción") return; // encabezados

            if (seccion === "tarjeta") {
                if (/^(Total|Subtotal) de /.test(primera)) {
                    if (tarjeta) tarjeta.subtotal = pares(f.slice(1));
                    seccion = null;
                    return;
                }
                const importe = monto(f[4]) || monto(f[5]);
                if (!importe) return;
                const fechaFila = fecha(f[0]);
                if (fechaFila) ultimaFecha = fechaFila;

                const mc = RE_CUOTA.exec(texto(f[2]));
                const comprobante = texto(f[3]).replace(/\D+$/, "");
                movimientos.push({
                    fecha: ultimaFecha,
                    descripcion: texto(f[1]),
                    detalle: "",
                    cuota: mc ? { numero: Number(mc[1]), total: Number(mc[2]) } : null,
                    comprobante: /^\d+$/.test(comprobante) ? comprobante : null,
                    moneda: importe.moneda,
                    monto: importe.valor,
                    tarjeta: tarjeta ? tarjeta.terminacion : null,
                    esImpuesto: false,
                });
                return;
            }

            if (seccion === "impuestos") {
                const importe = monto(f[1]);
                if (!importe) return;
                movimientos.push({
                    fecha: cierre,
                    descripcion: texto(f[0]),
                    detalle: "",
                    cuota: null,
                    comprobante: null,
                    moneda: importe.moneda,
                    monto: importe.valor,
                    tarjeta: null,
                    esImpuesto: true,
                });
            }
        });

        if (!doc.total) throw new Error("No encontré el \"Total a pagar\" del resumen.");
        if (!doc.tarjetas.length) throw new Error("No encontré ninguna tarjeta en el resumen.");

        doc.mesSugerido = H.mesAnterior(vencimiento.slice(0, 7));
        doc.id = "visa-santander-" + doc.tarjetas.map(t => t.terminacion).join("+") + "-" + vencimiento;
        doc.impuestos = { ARS: 0, USD: 0 };
        for (const m of movimientos) if (m.esImpuesto) doc.impuestos[m.moneda] += m.monto;

        return { documento: doc, movimientos, validacion: H.lectorVisaSantander.validar(doc, movimientos) };
    }

    // "Últimos consumos": solo lo necesario para el aviso.
    function leerAdelanto(filas) {
        const { cierre, vencimiento } = leerFechas(filas);
        const i = filas.findIndex(f => texto(f[0]) === "Consumido hasta el momento");
        return {
            adelanto: true,
            cierre,
            vencimiento,
            consumido: i >= 0 ? pares(filas[i + 1] || []) : { ARS: 0, USD: 0 },
        };
    }

    // buffer: ArrayBuffer/Uint8Array del archivo. Devuelve:
    //   null                      si no es un Excel de Visa Santander,
    //   { adelanto: true, ... }   si es "Últimos consumos" (no se importa),
    //   { documento, movimientos, validacion }  si es un resumen cerrado.
    function leer(buffer, XLSXlib) {
        const libro = XLSXlib.read(buffer, { type: "array" });
        const hoja = hojaVisa(libro, XLSXlib);
        if (!hoja) return null;
        return hoja.tipo === "adelanto" ? leerAdelanto(hoja.filas) : leerFilas(hoja.filas);
    }

    // Qué es el archivo según sus primeros bytes, sin mirar la extensión.
    function tipoDeArchivo(bytes) {
        const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const empieza = (...cod) => cod.every((c, i) => b[i] === c);
        if (empieza(0x25, 0x50, 0x44, 0x46)) return "pdf";                                  // %PDF
        if (empieza(0x50, 0x4B, 0x03, 0x04)) return "excel";                                // xlsx (zip)
        if (empieza(0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1)) return "excel";        // xls viejo
        return "texto";                                                                      // csv u otro
    }

    H.lectorVisaExcel = { leer, leerFilas, tipoDeArchivo };

})(globalThis.Hormiguero ||= {});
