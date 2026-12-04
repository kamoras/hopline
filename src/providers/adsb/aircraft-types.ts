/** What riders call the common airliner types, by ICAO type designator ("B38M" is a Boeing 737 MAX 8). */
const TYPES: Record<string, string> = {
  A19N: "Airbus A319neo", A20N: "Airbus A320neo", A21N: "Airbus A321neo", A318: "Airbus A318", A319: "Airbus A319", A320: "Airbus A320",
  A321: "Airbus A321", A332: "Airbus A330-200", A333: "Airbus A330-300", A338: "Airbus A330-800", A339: "Airbus A330-900",
  A343: "Airbus A340-300", A346: "Airbus A340-600", A359: "Airbus A350-900", A35K: "Airbus A350-1000", A388: "Airbus A380",
  BCS1: "Airbus A220-100", BCS3: "Airbus A220-300", B712: "Boeing 717", B732: "Boeing 737-200", B733: "Boeing 737-300",
  B734: "Boeing 737-400", B735: "Boeing 737-500", B736: "Boeing 737-600", B737: "Boeing 737-700", B738: "Boeing 737-800",
  B739: "Boeing 737-900", B37M: "Boeing 737 MAX 7", B38M: "Boeing 737 MAX 8", B39M: "Boeing 737 MAX 9", B3XM: "Boeing 737 MAX 10",
  B744: "Boeing 747-400", B748: "Boeing 747-8", B752: "Boeing 757-200", B753: "Boeing 757-300", B762: "Boeing 767-200",
  B763: "Boeing 767-300", B764: "Boeing 767-400", B772: "Boeing 777-200", B77L: "Boeing 777-200LR", B773: "Boeing 777-300",
  B77W: "Boeing 777-300ER", B778: "Boeing 777-8", B779: "Boeing 777-9", B788: "Boeing 787-8", B789: "Boeing 787-9",
  B78X: "Boeing 787-10", CRJ2: "Bombardier CRJ200", CRJ7: "Bombardier CRJ700", CRJ9: "Bombardier CRJ900", CRJX: "Bombardier CRJ1000",
  E135: "Embraer ERJ-135", E145: "Embraer ERJ-145", E170: "Embraer 170", E75L: "Embraer 175", E75S: "Embraer 175",
  E190: "Embraer 190", E195: "Embraer 195", E290: "Embraer E190-E2", E295: "Embraer E195-E2", DH8D: "De Havilland Dash 8-400",
  DH8C: "De Havilland Dash 8-300", AT72: "ATR 72", AT76: "ATR 72-600", AT45: "ATR 42-500", MD11: "McDonnell Douglas MD-11",
  MD88: "McDonnell Douglas MD-88", MD90: "McDonnell Douglas MD-90", DC10: "McDonnell Douglas DC-10", C208: "Cessna Caravan",
  CL30: "Bombardier Challenger 300", CL35: "Bombardier Challenger 350", CL60: "Bombardier Challenger 600", GLEX: "Bombardier Global Express",
  GL5T: "Bombardier Global 5000", GL7T: "Bombardier Global 7500", GLF4: "Gulfstream IV", GLF5: "Gulfstream V", GLF6: "Gulfstream G650",
  G280: "Gulfstream G280", C56X: "Cessna Citation Excel", C680: "Cessna Citation Sovereign", C68A: "Cessna Citation Latitude",
  C700: "Cessna Citation Longitude", E55P: "Embraer Phenom 300", PC12: "Pilatus PC-12", PC24: "Pilatus PC-24", F900: "Dassault Falcon 900",
  FA7X: "Dassault Falcon 7X", FA8X: "Dassault Falcon 8X", LJ45: "Learjet 45", BE20: "Beechcraft King Air 200", A306: "Airbus A300-600",
};

export const aircraftName = (type: string | undefined): string | undefined => (type ? TYPES[type.toUpperCase()] : undefined);
