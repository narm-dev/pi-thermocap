import Darwin
import Foundation
import IOKit

// MARK: - Low-level AppleSMC IOKit Client

enum SMCError: Error, CustomStringConvertible {
    case serviceNotFound
    case openFailed(kern_return_t)
    case callFailed(String, kern_return_t, UInt8)
    case invalidKey(String)
    case unsupportedType(String, String)
    case rootRequired
    case noFans
    case unlockTimeout(String)

    var description: String {
        switch self {
        case .serviceNotFound:
            return "AppleSMC IOKit service not found"
        case .openFailed(let kr):
            return "Failed to open AppleSMC connection (kern_return=\(kr))"
        case .callFailed(let key, let kr, let smcResult):
            return "SMC call failed for '\(key)' (kern_return=\(kr), smc_result=\(smcResult))"
        case .invalidKey(let k):
            return "Invalid 4-char SMC key: \(k)"
        case .unsupportedType(let key, let t):
            return "Unsupported SMC data type '\(t)' for key '\(key)'"
        case .rootRequired:
            return "Root privileges required to write SMC fan keys. Run: sudo thcap setup (or sudo npx pi-thermocap setup)"
        case .noFans:
            return "This Mac has no cooling fans (FNum=0, e.g. MacBook Air). Temperature monitoring still works via 'status'."
        case .unlockTimeout(let detail):
            return "Timed out switching fan to manual mode (\(detail))"
        }
    }
}

struct SMCValue {
    let key: String
    let dataType: String
    let dataSize: UInt32
    let bytes: [UInt8]

    var floatValue: Double? {
        switch dataType {
        case "flt ":
            guard bytes.count >= 4 else { return nil }
            let bits = UInt32(bytes[0])
                | (UInt32(bytes[1]) << 8)
                | (UInt32(bytes[2]) << 16)
                | (UInt32(bytes[3]) << 24)
            return Double(Float(bitPattern: bits))
        case "fpe2":
            guard bytes.count >= 2 else { return nil }
            let raw = (UInt16(bytes[0]) << 8) | UInt16(bytes[1])
            return Double(raw) / 4.0
        case "sp78":
            guard bytes.count >= 2 else { return nil }
            let raw = Int16(bitPattern: (UInt16(bytes[0]) << 8) | UInt16(bytes[1]))
            return Double(raw) / 256.0
        case "ui8 ", "flag":
            guard bytes.count >= 1 else { return nil }
            return Double(bytes[0])
        case "ui16":
            guard bytes.count >= 2 else { return nil }
            let raw = (UInt16(bytes[0]) << 8) | UInt16(bytes[1])
            return Double(raw)
        case "ui32":
            guard bytes.count >= 4 else { return nil }
            let raw = (UInt32(bytes[0]) << 24)
                | (UInt32(bytes[1]) << 16)
                | (UInt32(bytes[2]) << 8)
                | UInt32(bytes[3])
            return Double(raw)
        default:
            return nil
        }
    }
}

final class SMCClient {
    private static let kernelIndexSMC: UInt32 = 2
    private static let cmdReadBytes: UInt8 = 5
    private static let cmdWriteBytes: UInt8 = 6
    private static let cmdGetKeyFromIndex: UInt8 = 8
    private static let cmdGetKeyInfo: UInt8 = 9

    private var conn: io_connect_t = 0

    init() throws {
        let matching = IOServiceMatching("AppleSMC")
        let service = IOServiceGetMatchingService(0, matching)
        guard service != 0 else {
            throw SMCError.serviceNotFound
        }
        defer { IOObjectRelease(service) }

        let kr = IOServiceOpen(service, mach_task_self_, 0, &conn)
        guard kr == KERN_SUCCESS else {
            throw SMCError.openFailed(kr)
        }
    }

    deinit {
        if conn != 0 {
            IOServiceClose(conn)
        }
    }

    static func fourCC(_ s: String) throws -> UInt32 {
        let utf8 = Array(s.utf8)
        guard utf8.count == 4 else { throw SMCError.invalidKey(s) }
        return (UInt32(utf8[0]) << 24)
            | (UInt32(utf8[1]) << 16)
            | (UInt32(utf8[2]) << 8)
            | UInt32(utf8[3])
    }

    static func fourCCString(_ code: UInt32) -> String {
        let chars: [UInt8] = [
            UInt8((code >> 24) & 0xff),
            UInt8((code >> 16) & 0xff),
            UInt8((code >> 8) & 0xff),
            UInt8(code & 0xff),
        ]
        return String(bytes: chars, encoding: .ascii) ?? "????"
    }

    private func call(_ input: SMCParamStruct, keyLabel: String) throws -> SMCParamStruct {
        var inp = input
        var out = SMCParamStruct()
        var outSize = MemoryLayout<SMCParamStruct>.size
        let kr = IOConnectCallStructMethod(
            conn,
            Self.kernelIndexSMC,
            &inp,
            MemoryLayout<SMCParamStruct>.size,
            &out,
            &outSize
        )
        guard kr == KERN_SUCCESS && out.result == 0 else {
            throw SMCError.callFailed(keyLabel, kr, out.result)
        }
        return out
    }

    func readKeyInfo(_ key: String) throws -> (dataSize: UInt32, dataType: String) {
        var inp = SMCParamStruct()
        inp.key = try Self.fourCC(key)
        inp.data8 = Self.cmdGetKeyInfo
        let out = try call(inp, keyLabel: key)
        return (out.keyInfo.dataSize, Self.fourCCString(out.keyInfo.dataType))
    }

    func read(_ key: String) throws -> SMCValue {
        let info = try readKeyInfo(key)
        var inp = SMCParamStruct()
        inp.key = try Self.fourCC(key)
        inp.keyInfo.dataSize = info.dataSize
        inp.data8 = Self.cmdReadBytes
        let out = try call(inp, keyLabel: key)

        let count = Int(min(info.dataSize, 32))
        var bytes = [UInt8](repeating: 0, count: count)
        withUnsafeBytes(of: out.bytes) { raw in
            for i in 0..<count {
                bytes[i] = raw[i]
            }
        }
        return SMCValue(key: key, dataType: info.dataType, dataSize: info.dataSize, bytes: bytes)
    }

    func writeRaw(_ key: String, bytes: [UInt8], dataSize: UInt32) throws {
        var inp = SMCParamStruct()
        inp.key = try Self.fourCC(key)
        inp.keyInfo.dataSize = dataSize
        inp.data8 = Self.cmdWriteBytes

        withUnsafeMutableBytes(of: &inp.bytes) { dest in
            let count = min(bytes.count, min(Int(dataSize), 32))
            for i in 0..<count {
                dest[i] = bytes[i]
            }
        }
        _ = try call(inp, keyLabel: key)
    }

    func writeUInt8(_ key: String, value: UInt8) throws {
        let info = try readKeyInfo(key)
        guard info.dataType == "ui8 " || info.dataType == "flag" else {
            throw SMCError.unsupportedType(key, info.dataType)
        }
        try writeRaw(key, bytes: [value], dataSize: info.dataSize)
    }

    func writeRPM(_ key: String, rpm: Double) throws {
        let info = try readKeyInfo(key)
        switch info.dataType {
        case "flt ":
            let bits = Float(rpm).bitPattern
            let bytes: [UInt8] = [
                UInt8(bits & 0xff),
                UInt8((bits >> 8) & 0xff),
                UInt8((bits >> 16) & 0xff),
                UInt8((bits >> 24) & 0xff),
            ]
            try writeRaw(key, bytes: bytes, dataSize: 4)
        case "fpe2":
            let clamped = max(0, min(16383, Int(rpm.rounded())))
            let encoded = UInt16(clamped << 2)
            let bytes: [UInt8] = [UInt8((encoded >> 8) & 0xff), UInt8(encoded & 0xff)]
            try writeRaw(key, bytes: bytes, dataSize: 2)
        default:
            throw SMCError.unsupportedType(key, info.dataType)
        }
    }

    func enumerateTemperatureKeys() -> [(key: String, type: String, celsius: Double)] {
        guard let countVal = try? read("#KEY"), let total = countVal.floatValue, total > 0 else {
            return []
        }
        var results: [(String, String, Double)] = []
        let limit = min(Int(total), 4096)
        for idx in 0..<limit {
            var inp = SMCParamStruct()
            inp.data8 = Self.cmdGetKeyFromIndex
            inp.data32 = UInt32(idx)
            guard let out = try? call(inp, keyLabel: "#\(idx)") else { continue }
            let keyName = Self.fourCCString(out.key)
            guard keyName.hasPrefix("T") else { continue }
            if let val = try? read(keyName), let c = val.floatValue, c > 5.0 && c < 125.0 {
                results.append((keyName, val.dataType, (c * 10.0).rounded() / 10.0))
            }
        }
        return results
    }
}

// MARK: - Thermal Sensors (CPU / GPU / SoC / SSD / Battery)

struct ThermalSummary: Encodable {
    let cpuTempC: Double?
    let cpuPeakC: Double?
    let gpuTempC: Double?
    let gpuPeakC: Double?
    let socTempC: Double?
    let ssdTempC: Double?
    let batteryTempC: Double?
}

func round1(_ v: Double) -> Double {
    (v * 10.0).rounded() / 10.0
}

enum ChipGen {
    case m1, m2, m3, m4Base, m4ProMax, m5, m6, unknown
}

func detectChipGen() -> ChipGen {
    var size: Int = 0
    sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0)
    guard size > 0 else { return .unknown }
    var buf = [CChar](repeating: 0, count: size)
    sysctlbyname("machdep.cpu.brand_string", &buf, &size, nil, 0)
    let brand = String(cString: buf).lowercased()
    if brand.contains("m6") { return .m6 }
    if brand.contains("m5") { return .m5 }
    if brand.contains("m4") {
        return (brand.contains("pro") || brand.contains("max") || brand.contains("ultra"))
            ? .m4ProMax
            : .m4Base
    }
    if brand.contains("m3") { return .m3 }
    if brand.contains("m2") { return .m2 }
    if brand.contains("m1") { return .m1 }
    return .unknown
}

// Exact generational SMC sensor tables matching exelban/stats (Modules/Sensors/values.swift)
func statsSensorKeys(for gen: ChipGen) -> (cpu: [String], gpu: [String]) {
    switch gen {
    case .m1:
        return (
            cpu: ["Tp09", "Tp0T", "Tp01", "Tp05", "Tp0D", "Tp0H", "Tp0L", "Tp0P", "Tp0X", "Tp0b"],
            gpu: ["Tg05", "Tg0D", "Tg0L", "Tg0T"]
        )
    case .m2:
        return (
            cpu: ["Tp1h", "Tp1t", "Tp1p", "Tp1l", "Tp01", "Tp05", "Tp09", "Tp0D", "Tp0X", "Tp0b", "Tp0f", "Tp0j"],
            gpu: ["Tg0f", "Tg0j"]
        )
    case .m3:
        return (
            cpu: ["Te05", "Te0L", "Te0P", "Te0S", "Tf04", "Tf09", "Tf0A", "Tf0B", "Tf0D", "Tf0E", "Tf44", "Tf49", "Tf4A", "Tf4B", "Tf4D", "Tf4E"],
            gpu: ["Tf14", "Tf18", "Tf19", "Tf1A", "Tf24", "Tf28", "Tf29", "Tf2A"]
        )
    case .m4Base:
        return (
            cpu: ["Te05", "Te0S", "Te09", "Te0H", "Tp01", "Tp05", "Tp09", "Tp0D", "Tp0V", "Tp0Y", "Tp0b", "Tp0e"],
            gpu: ["Tg0G", "Tg0H", "Tg0K", "Tg0L", "Tg0d", "Tg0e", "Tg0j", "Tg0k"]
        )
    case .m4ProMax:
        return (
            cpu: ["Te05", "Te0S", "Te09", "Te0H", "Tp01", "Tp05", "Tp09", "Tp0D", "Tp0V", "Tp0Y", "Tp0b", "Tp0e"],
            gpu: ["Tg1U", "Tg1k", "Tg0K", "Tg0L", "Tg0d", "Tg0e", "Tg0j", "Tg0k"]
        )
    case .m5:
        return (
            cpu: ["Tp00", "Tp04", "Tp08", "Tp0C", "Tp0G", "Tp0K", "Tp0O", "Tp0R", "Tp0U", "Tp0X", "Tp0a", "Tp0d", "Tp0g", "Tp0j", "Tp0m", "Tp0p", "Tp0u", "Tp0y"],
            gpu: ["Tg0U", "Tg0X", "Tg0d", "Tg0g", "Tg0j", "Tg1Y", "Tg1c", "Tg1g"]
        )
    case .m6:
        return (
            cpu: ["Tp0j", "Tp0g", "Tp09", "Tp07", "Tp0m", "Tp0L", "Tp0I", "Tp0d", "Tp0E", "Tp0G", "Tp0b", "Tp05", "Te07", "Te08", "Te09", "Te0c", "Te0h", "Te0i"],
            gpu: ["Tg1e", "Tg0d", "Tg0c", "Tg0b", "Tg1c", "Tg1d", "Tg07", "Tg1f", "Tg09", "Tg0a", "Tg1g", "Tg1h"]
        )
    case .unknown:
        return (
            cpu: ["Te05", "Te0S", "Tp01", "Tp05", "Tp09", "Tp0D", "Tp0H", "Tp0L", "Tp0P", "Tp0T", "Tp0X", "Tp0b"],
            gpu: ["Tg1U", "Tg1k", "Tg0K", "Tg0L", "Tg0d", "Tg0e", "Tg0j", "Tg0k", "Tg05", "Tg0D", "Tg0f"]
        )
    }
}

func readValidTemps(smc: SMCClient, keys: [String]) -> [Double] {
    var vals: [Double] = []
    for k in keys {
        // Matches exelban/stats bounds: ignore 0 or > 110 (and < 10 broken sensor readings)
        if let v = try? smc.read(k), let c = v.floatValue, c >= 10.0 && c <= 110.0 {
            vals.append(c)
        }
    }
    return vals
}

func readIOHIDTemperatures() -> [(name: String, celsius: Double)] {
    guard let client = IOHIDEventSystemClientCreate(kCFAllocatorDefault) else {
        return []
    }
    let matching: CFDictionary = [
        "PrimaryUsagePage": 0xff00,
        "PrimaryUsage": 5,
    ] as CFDictionary
    _ = IOHIDEventSystemClientSetMatching(client, matching)

    guard let cfServices = IOHIDEventSystemClientCopyServices(client) else {
        return []
    }
    let count = CFArrayGetCount(cfServices)
    let kIOHIDEventTypeTemperature: Int64 = 15
    let tempField: Int32 = Int32(kIOHIDEventTypeTemperature << 16)

    var results: [(String, Double)] = []
    for i in 0..<count {
        guard let rawPtr = CFArrayGetValueAtIndex(cfServices, i) else { continue }
        let service = unsafeBitCast(rawPtr, to: IOHIDServiceClientRef.self)
        let product =
            (IOHIDServiceClientCopyProperty(service, "Product" as CFString) as? String) ?? "unknown"
        if let event = IOHIDServiceClientCopyEvent(service, kIOHIDEventTypeTemperature, 0, 0) {
            let temp = IOHIDEventGetFloatValue(event, tempField)
            if temp > 5.0 && temp < 125.0 {
                results.append((product, round1(temp)))
            }
        }
    }
    return results.sorted { $0.0 < $1.0 }
}

func readThermalSummary(smc: SMCClient) -> ThermalSummary {
    let gen = detectChipGen()
    let keys = statsSensorKeys(for: gen)

    var cpuVals = readValidTemps(smc: smc, keys: keys.cpu)
    if cpuVals.isEmpty {
        cpuVals = readValidTemps(smc: smc, keys: statsSensorKeys(for: .unknown).cpu)
    }

    var gpuVals = readValidTemps(smc: smc, keys: keys.gpu)
    if gpuVals.isEmpty {
        gpuVals = readValidTemps(smc: smc, keys: statsSensorKeys(for: .unknown).gpu)
    }

    let socVals = readValidTemps(smc: smc, keys: ["Ts00", "Ts04", "Ts08", "Ts0C", "Ts0G", "Ts0K"])
    let ssdVals = readValidTemps(smc: smc, keys: ["TH0a", "TH0b", "TH0x"])
    let batVals = readValidTemps(smc: smc, keys: ["TB0T", "TB1T", "TB2T"])

    let avg: ([Double]) -> Double? = { arr in
        guard !arr.isEmpty else { return nil }
        return round1(arr.reduce(0, +) / Double(arr.count))
    }

    return ThermalSummary(
        cpuTempC: avg(cpuVals),
        cpuPeakC: cpuVals.max().map(round1),
        gpuTempC: avg(gpuVals),
        gpuPeakC: gpuVals.max().map(round1),
        socTempC: avg(socVals),
        ssdTempC: avg(ssdVals),
        batteryTempC: avg(batVals)
    )
}

// MARK: - Fan Controller

struct FanSnapshot: Encodable {
    let index: Int
    let currentRpm: Int
    let targetRpm: Int
    let minRpm: Int
    let maxRpm: Int
    let percent: Int
    let mode: Int
    let modeName: String
}

let HELPER_VERSION = "0.1.2"

struct StatusReport: Encodable {
    let ok: Bool
    let helperVersion: String
    let action: String
    let fanCount: Int
    let ftst: Int?
    let fans: [FanSnapshot]
    let thermal: ThermalSummary
    let safetyFloorPercent: Int?
    let safetyNote: String?
}

func modeName(_ mode: Int) -> String {
    switch mode {
    case 0: return "auto"
    case 1: return "manual"
    case 3: return "system"
    default: return "mode(\(mode))"
    }
}

func computePercent(rpm: Int, minRpm: Int, maxRpm: Int) -> Int {
    if rpm <= 0 { return 0 }
    if maxRpm <= minRpm { return 0 }
    let pct = Double(rpm - minRpm) / Double(maxRpm - minRpm) * 100.0
    return max(0, min(100, Int(pct.rounded())))
}

func readFans(smc: SMCClient) throws -> (fanCount: Int, ftst: Int?, fans: [FanSnapshot]) {
    let fnumVal = try smc.read("FNum")
    let fanCount = Int(fnumVal.floatValue ?? 0)
    let ftst = (try? smc.read("Ftst"))?.floatValue.map { Int($0) }

    var fans: [FanSnapshot] = []
    for i in 0..<fanCount {
        let ac = Int(((try? smc.read("F\(i)Ac"))?.floatValue ?? 0).rounded())
        let tg = Int(((try? smc.read("F\(i)Tg"))?.floatValue ?? 0).rounded())
        let mn = Int(((try? smc.read("F\(i)Mn"))?.floatValue ?? 1200).rounded())
        let mx = Int(((try? smc.read("F\(i)Mx"))?.floatValue ?? 5800).rounded())
        let md = Int(((try? smc.read("F\(i)Md"))?.floatValue ?? -1).rounded())
        fans.append(
            FanSnapshot(
                index: i,
                currentRpm: ac,
                targetRpm: tg,
                minRpm: mn,
                maxRpm: mx,
                percent: computePercent(rpm: ac, minRpm: mn, maxRpm: mx),
                mode: md,
                modeName: modeName(md)
            )
        )
    }
    return (fanCount, ftst, fans)
}

func buildReport(
    smc: SMCClient,
    action: String,
    safetyFloorPercent: Int? = nil,
    safetyNote: String? = nil
) throws -> StatusReport {
    let (fanCount, ftst, fans) = try readFans(smc: smc)
    let thermal = readThermalSummary(smc: smc)
    return StatusReport(
        ok: true,
        helperVersion: HELPER_VERSION,
        action: action,
        fanCount: fanCount,
        ftst: ftst,
        fans: fans,
        thermal: thermal,
        safetyFloorPercent: safetyFloorPercent,
        safetyNote: safetyNote
    )
}

/// Hardware thermal safety floor to prevent starving cooling at high temperatures.
func computeThermalSafetyFloor(thermal: ThermalSummary) -> (minPercent: Int, reason: String?) {
    let avgHot = max(thermal.cpuTempC ?? 0, thermal.gpuTempC ?? 0)
    let peakHot = max(thermal.cpuPeakC ?? 0, thermal.gpuPeakC ?? 0)

    if avgHot >= 90.0 || peakHot >= 98.0 {
        return (
            100,
            String(
                format: "Thermal safety override: avg %.1f°C / peak %.1f°C >= emergency limit -> forced 100%%",
                avgHot, peakHot
            )
        )
    }
    if avgHot >= 80.0 {
        return (
            70,
            String(format: "Thermal safety floor: %.1f°C >= 80°C -> minimum 70%%", avgHot)
        )
    }
    return (0, nil)
}

func requireRoot() throws {
    if geteuid() != 0 {
        throw SMCError.rootRequired
    }
}

func unlockManualMode(smc: SMCClient, fanCount: Int) throws {
    let hasFtst = (try? smc.readKeyInfo("Ftst")) != nil
    if hasFtst {
        let curFtst = Int((try? smc.read("Ftst"))?.floatValue ?? 0)
        if curFtst != 1 {
            try smc.writeUInt8("Ftst", value: 1)
        }
    }

    // On M3/M4 Pro, waking from 0 RPM System Mode (Mode 3) after Ftst=1 can take up to ~10-13s
    let deadline = Date().addingTimeInterval(15.0)
    while true {
        var allManual = true
        for i in 0..<fanCount {
            let mdKey = "F\(i)Md"
            try? smc.writeUInt8(mdKey, value: 1)
            let curMd = Int((try? smc.read(mdKey))?.floatValue ?? -1)
            if curMd != 1 {
                allManual = false
            }
        }
        if allManual {
            return
        }
        if Date() >= deadline {
            if hasFtst { try? smc.writeUInt8("Ftst", value: 0) }
            for i in 0..<fanCount { try? smc.writeUInt8("F\(i)Md", value: 0) }
            throw SMCError.unlockTimeout("F*Md stayed locked by thermalmonitord after 15s")
        }
        usleep(250_000)
    }
}

@discardableResult
func setFansTarget(smc: SMCClient, resolver: (FanSnapshot) -> Double) throws -> (appliedFloorPercent: Int?, note: String?) {
    try requireRoot()
    let (fanCount, _, fans) = try readFans(smc: smc)
    guard fanCount > 0 else { throw SMCError.noFans }

    let thermal = readThermalSummary(smc: smc)
    let floor = computeThermalSafetyFloor(thermal: thermal)

    try unlockManualMode(smc: smc, fanCount: fanCount)

    var expectedTargets: [Int: Int] = [:]
    var floorTriggered = false
    do {
        for fan in fans {
            let desired = resolver(fan)
            var target = max(Double(fan.minRpm), min(Double(fan.maxRpm), desired))
            if floor.minPercent > 0 {
                let span = Double(fan.maxRpm - fan.minRpm)
                let floorRpm = Double(fan.minRpm) + span * (Double(floor.minPercent) / 100.0)
                if target < floorRpm - 1.0 {
                    target = floorRpm
                    floorTriggered = true
                }
            }
            try smc.writeRPM("F\(fan.index)Tg", rpm: target)
            expectedTargets[fan.index] = Int(target.rounded())
        }
    } catch {
        // Roll back manual mode immediately so fans are never left stuck at a stale low RPM
        try? setFansAuto(smc: smc)
        throw error
    }

    // Brief confirmation poll (up to 1.2s) so SMC target readback reflects the write
    let deadline = Date().addingTimeInterval(1.2)
    while Date() < deadline {
        var allConfirmed = true
        for (idx, expected) in expectedTargets {
            let tg = Int(((try? smc.read("F\(idx)Tg"))?.floatValue ?? -1).rounded())
            if abs(tg - expected) > 50 {
                allConfirmed = false
                break
            }
        }
        if allConfirmed { break }
        usleep(120_000)
    }

    return floorTriggered ? (floor.minPercent, floor.reason) : (nil, nil)
}

func setFansAuto(smc: SMCClient) throws {
    try requireRoot()
    let (fanCount, _, _) = try readFans(smc: smc)
    guard fanCount > 0 else { throw SMCError.noFans }
    let hasFtst = (try? smc.readKeyInfo("Ftst")) != nil

    // Clear Ftst first so thermalmonitord can reclaim control cleanly
    if hasFtst {
        try smc.writeUInt8("Ftst", value: 0)
    }
    for i in 0..<fanCount {
        try? smc.writeUInt8("F\(i)Md", value: 0)
    }

    // Confirm SMC exited manual mode (up to 2.5s)
    let deadline = Date().addingTimeInterval(2.5)
    while Date() < deadline {
        let ftstNow = hasFtst ? Int((try? smc.read("Ftst"))?.floatValue ?? 0) : 0
        var anyManual = false
        for i in 0..<fanCount {
            let md = Int((try? smc.read("F\(i)Md"))?.floatValue ?? 0)
            if md == 1 { anyManual = true }
        }
        if ftstNow == 0 && !anyManual {
            break
        }
        if hasFtst && ftstNow != 0 {
            try? smc.writeUInt8("Ftst", value: 0)
        }
        for i in 0..<fanCount {
            try? smc.writeUInt8("F\(i)Md", value: 0)
        }
        usleep(200_000)
    }
}

// MARK: - Output Formatting

func printReport(_ report: StatusReport, asJson: Bool) {
    if asJson {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(report), let str = String(data: data, encoding: .utf8) {
            print(str)
        }
        return
    }

    if let ftst = report.ftst {
        print("FNum: \(report.fanCount) | Ftst: \(ftst)")
    } else {
        print("FNum: \(report.fanCount)")
    }
    for f in report.fans {
        print("Fan \(f.index): current \(f.currentRpm) RPM (\(f.percent)%), target \(f.targetRpm) RPM, min \(f.minRpm), max \(f.maxRpm) (\(f.modeName))")
    }
    var parts: [String] = []
    if let cpu = report.thermal.cpuTempC {
        let peak = report.thermal.cpuPeakC.map { String(format: " peak %.1f°C", $0) } ?? ""
        parts.append(String(format: "CPU %.1f°C%@", cpu, peak))
    }
    if let gpu = report.thermal.gpuTempC {
        let peak = report.thermal.gpuPeakC.map { String(format: " peak %.1f°C", $0) } ?? ""
        parts.append(String(format: "GPU %.1f°C%@", gpu, peak))
    }
    if let soc = report.thermal.socTempC {
        parts.append(String(format: "SoC %.1f°C", soc))
    }
    if let ssd = report.thermal.ssdTempC {
        parts.append(String(format: "SSD %.1f°C", ssd))
    }
    if !parts.isEmpty {
        print("Thermal: " + parts.joined(separator: " | "))
    }
    if let note = report.safetyNote {
        print("Safety: \(note)")
    }
}

func printUsage() {
    print("""
    thermocap-smc — Lightweight Apple Silicon SMC fan & thermal helper (used by pi-thermocap / thcap)

    Usage:
      thermocap-smc status [--json]
      thermocap-smc version [--json]
      thermocap-smc sensors [--json]
      thermocap-smc scan                 (enumerate all IOHID & AppleSMC T* keys)
      thermocap-smc max [--json]         (100% max RPM; requires root)
      thermocap-smc high [--json]        (75% RPM; requires root)
      thermocap-smc pct <0-100> [--json] (percentage of min..max RPM; requires root)
      thermocap-smc set <rpm> [--json]   (fixed RPM clamped to min..max; requires root)
      thermocap-smc auto [--json]        (return control to macOS; requires root)
    """)
}

// MARK: - Main

struct ErrorReport: Encodable {
    let ok: Bool = false
    let error: String
}

let rawArgs = Array(CommandLine.arguments.dropFirst())
let asJson = rawArgs.contains("--json")
let positional = rawArgs.filter { $0 != "--json" }
let cmd = positional.first ?? "status"

if cmd == "-h" || cmd == "--help" || cmd == "help" {
    printUsage()
    exit(0)
}

if cmd == "version" || cmd == "--version" || cmd == "-v" {
    if asJson {
        print("{\"helperVersion\":\"\(HELPER_VERSION)\"}")
    } else {
        print(HELPER_VERSION)
    }
    exit(0)
}

do {
    let smc = try SMCClient()
    switch cmd {
    case "status", "probe":
        let report = try buildReport(smc: smc, action: "status")
        printReport(report, asJson: asJson)

    case "sensors":
        let thermal = readThermalSummary(smc: smc)
        if asJson {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            if let data = try? encoder.encode(thermal), let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        } else {
            if let v = thermal.cpuTempC { print(String(format: "CPU: %.1f C (peak %.1f C)", v, thermal.cpuPeakC ?? v)) }
            if let v = thermal.gpuTempC { print(String(format: "GPU: %.1f C (peak %.1f C)", v, thermal.gpuPeakC ?? v)) }
            if let v = thermal.socTempC { print(String(format: "SoC: %.1f C", v)) }
            if let v = thermal.ssdTempC { print(String(format: "SSD: %.1f C", v)) }
            if let v = thermal.batteryTempC { print(String(format: "Battery: %.1f C", v)) }
        }

    case "scan":
        print("=== IOHID Thermal Sensors ===")
        for item in readIOHIDTemperatures() {
            print(String(format: "  %-32s : %.1f°C", (item.name as NSString).utf8String!, item.celsius))
        }
        print("\n=== AppleSMC T* Keys ===")
        for item in smc.enumerateTemperatureKeys() {
            print(String(format: "  %@ (%@) : %.1f°C", item.key, item.type, item.celsius))
        }

    case "max":
        let safety = try setFansTarget(smc: smc) { Double($0.maxRpm) }
        let report = try buildReport(smc: smc, action: "max", safetyFloorPercent: safety.appliedFloorPercent, safetyNote: safety.note)
        printReport(report, asJson: asJson)

    case "high":
        let safety = try setFansTarget(smc: smc) { fan in
            let span = Double(fan.maxRpm - fan.minRpm)
            return ((Double(fan.minRpm) + span * 0.75) / 100.0).rounded() * 100.0
        }
        let report = try buildReport(smc: smc, action: "high", safetyFloorPercent: safety.appliedFloorPercent, safetyNote: safety.note)
        printReport(report, asJson: asJson)

    case "pct":
        guard positional.count >= 2 else {
            fputs("Usage: thermocap-smc pct <0-100> [--json]\n", stderr)
            exit(2)
        }
        let cleaned = positional[1].replacingOccurrences(of: "%", with: "")
        guard let rawPct = Double(cleaned) else {
            fputs("Invalid percentage: \(positional[1])\n", stderr)
            exit(2)
        }
        let pct = max(0.0, min(100.0, rawPct))
        let safety = try setFansTarget(smc: smc) { fan in
            let span = Double(fan.maxRpm - fan.minRpm)
            return Double(fan.minRpm) + span * (pct / 100.0)
        }
        let report = try buildReport(smc: smc, action: "pct", safetyFloorPercent: safety.appliedFloorPercent, safetyNote: safety.note)
        printReport(report, asJson: asJson)

    case "set":
        guard positional.count >= 2, let rpm = Double(positional[1]) else {
            fputs("Usage: thermocap-smc set <rpm> [--json]\n", stderr)
            exit(2)
        }
        let safety = try setFansTarget(smc: smc) { _ in rpm }
        let report = try buildReport(smc: smc, action: "set", safetyFloorPercent: safety.appliedFloorPercent, safetyNote: safety.note)
        printReport(report, asJson: asJson)

    case "auto":
        try setFansAuto(smc: smc)
        let report = try buildReport(smc: smc, action: "auto")
        printReport(report, asJson: asJson)

    default:
        fputs("Unknown command: \(cmd)\n", stderr)
        printUsage()
        exit(2)
    }
} catch {
    if asJson {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        if let data = try? encoder.encode(ErrorReport(error: "\(error)")),
           let str = String(data: data, encoding: .utf8)
        {
            print(str)
        } else {
            print("{\"ok\":false,\"error\":\"internal encoding error\"}")
        }
    } else {
        fputs("Error: \(error)\n", stderr)
    }
    exit(1)
}
