const HEADERS = {
  Alunos: ['id', 'nome', 'turma', 'ativo', 'criado_em', 'codigo_hash', 'codigo_utilizado'],
  Codigos: ['codigo_hash', 'aluno_id', 'turma', 'ativo', 'utilizado'],
  Votos: ['turma', 'candidato_id', 'quantidade'],
  Configuracoes: ['turma', 'limite_votos', 'ativa']
};

export class LocalSheets {
  tables = Object.fromEntries(Object.keys(HEADERS).map(name => [name, []]));

  constructor() {
    // createHandler injects database adapters by spreading their methods.
    this.read = this.read.bind(this);
    this.append = this.append.bind(this);
    this.batchUpdateCells = this.batchUpdateCells.bind(this);
  }

  async read(tab) {
    return structuredClone(this.tables[tab] || []).filter(row => Object.values(row).some(value => value !== '' && value !== null && value !== undefined));
  }

  async append(tab, rows) {
    const headers = HEADERS[tab];
    if (!headers) throw new Error('Aba desconhecida no banco local.');
    for (const values of rows) this.tables[tab].push(Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
  }

  async batchUpdateCells(requests) {
    for (const { range, values } of requests) {
      const match = /^([A-Za-z]+)!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(range);
      if (!match) throw new Error('Intervalo inválido no banco local.');
      const [, tab, firstColumn, firstRow, lastColumn = firstColumn, lastRow = firstRow] = match;
      const rows = this.tables[tab];
      if (!rows) throw new Error('Aba desconhecida no banco local.');
      const columnIndex = column => [...column].reduce((index, char) => index * 26 + char.charCodeAt(0) - 64, 0) - 1;
      const startColumn = columnIndex(firstColumn);
      const endColumn = columnIndex(lastColumn);
      for (let rowOffset = 0; rowOffset <= Number(lastRow) - Number(firstRow); rowOffset++) {
        const rowIndex = Number(firstRow) - 2 + rowOffset;
        while (rows.length <= rowIndex) rows.push(Object.fromEntries(HEADERS[tab].map(header => [header, ''])));
        const cells = values[rowOffset] || [];
        for (let column = startColumn; column <= endColumn; column++) {
          rows[rowIndex][HEADERS[tab][column]] = cells[column - startColumn] ?? '';
        }
      }
    }
  }
}

export class LocalRedis {
  values = new Map();
  counters = new Map();

  async set(key, value, options = {}) {
    const current = this.values.get(key);
    if (current && current.expiresAt > Date.now() && options.nx) return null;
    this.values.set(key, { value, expiresAt: Date.now() + Number(options.px || 0) });
    return 'OK';
  }

  async eval(script, keys, args) {
    const key = keys[0];
    if (script.includes('INCR')) {
      const current = this.counters.get(key);
      if (current && current.expiresAt <= Date.now()) this.counters.delete(key);
      const previous = this.counters.get(key);
      const count = (previous?.count || 0) + 1;
      this.counters.set(key, { count, expiresAt: previous?.expiresAt || Date.now() + Number(args[0]) * 1000 });
      return count;
    }
    const current = this.values.get(key);
    if (current?.expiresAt > Date.now() && current.value === args[0]) {
      this.values.delete(key);
      return 1;
    }
    return 0;
  }
}
