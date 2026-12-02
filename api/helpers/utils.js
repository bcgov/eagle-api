'use strict';

var mongoose        = require('mongoose');
var NodeClam        = require('clamscan');
const analytics     = require('./analytics');
const parentRead    = require('./parentRead');
const { legislationSwitch } = require('./constants');
var MAX_LIMIT       = 1000;
const defaultLog      = require('winston').loggers.get('default');
var DEFAULT_PAGESIZE  = 25;
var MAX_PAGESIZE      = 500;

// ClamAV scanner instance (initialized on first use)
let clamScanner = null;

/**
 * Get or initialize the ClamAV scanner instance.
 * Uses TCP connection to remote ClamAV daemon.
 */
async function getClamScanner() {
  if (clamScanner) {
    return clamScanner;
  }

  const serviceHost = process.env.CLAMAV_SERVICE_HOST || '127.0.0.1';
  const servicePort = parseInt(process.env.CLAMAV_SERVICE_PORT, 10) || 3310;

  try {
    clamScanner = await new NodeClam().init({
      debugMode: false,
      clamdscan: {
        host: serviceHost,
        port: servicePort,
        timeout: 60000,
        localFallback: false,
        active: true,
      },
      clamscan: {
        active: false,  // Don't use local binary
      },
      preference: 'clamdscan',
    });
    defaultLog.info(`ClamAV scanner initialized: ${serviceHost}:${servicePort}`);
    return clamScanner;
  } catch (err) {
    defaultLog.error(`Failed to initialize ClamAV scanner: ${err.message}`);
    throw err;
  }
}

exports.buildQuery = function (property, values, query) {
  query = query || {};
  var oids = [];
  if (Array.isArray(values)) {
    values.forEach(function (i) {
      if (mongoose.Types.ObjectId.isValid(i)) {
        oids.push(new mongoose.Types.ObjectId(i));
      }
    });
  } else {
    if (mongoose.Types.ObjectId.isValid(values)) {
      oids.push(new mongoose.Types.ObjectId(values));
    }
  }
  return Object.assign(query, { [property]: {
    $in: oids
  }
  });
};

/**
 * Filter a fields array against an allowlist.
 * Replaces the repeated local getSanitizedFields pattern in every controller.
 */
exports.sanitizeFields = function (fields, allowedList) {
  if (!Array.isArray(fields)) return [];
  return fields.filter(f => allowedList.includes(f));
};

// ObjectId from a swagger param, or null when it is empty; throws { status: 400 } when invalid.
exports.getValidObjectId = function (param) {
  const val = param && param.value;
  if (!val) return null;
  if (!mongoose.Types.ObjectId.isValid(val)) {
    const err = new Error('Invalid ObjectId');
    err.status = 400;
    throw err;
  }
  return new mongoose.Types.ObjectId(val);
};

/**
 * True only for a 24-hex-digit string. ObjectId.isValid also passes any 12-character string and
 * some objects, which lets a request body steer a query.
 */
exports.isObjectIdString = function (value) {
  return typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);
};

exports.INVALID_CREATE_ID = '_id must be a 24-character lowercase hex string';
exports.CREATE_ID_TAKEN = 'A record with this _id already exists';

// DEMI mints the Eagle id before it creates and compares the echo exactly, so uppercase is refused.
// Null, empty or absent keeps the generated id; false means nothing was set.
exports.applyCreateId = function (doc, value) {
  if (value === undefined || value === null || value === '') {
    return true;
  }
  if (!exports.isObjectIdString(value) || value !== value.toLowerCase()) {
    defaultLog.info(`[createId] ${doc.constructor.modelName} create refused, _id ${String(JSON.stringify(value)).slice(0, 64)}`);
    return false;
  }
  doc._id = new mongoose.Types.ObjectId(value);
  return true;
};

// Mongo's duplicate key error on `_id`: on a create, the sent id is already taken.
exports.isDuplicateKey = function (err) {
  return !!err && err.code === 11000 && !!err.keyPattern && !!err.keyPattern._id;
};

exports.getBasePath = function (protocol, host) {
  return protocol + '://' + host;
};

/**
 * Scan a buffer for viruses using ClamAV.
 * @param {Buffer} buffer - The file buffer to scan
 * @returns {Promise<boolean>} - true if file is clean, false if infected or error
 */
exports.avScan = async function (buffer) {
  const stream = require('stream');
  const serviceHost = process.env.CLAMAV_SERVICE_HOST || '127.0.0.1';
  const servicePort = process.env.CLAMAV_SERVICE_PORT || '3310';

  try {
    const clam = await getClamScanner();

    // Create a readable stream from the buffer
    const bufferStream = new stream.PassThrough();
    bufferStream.end(buffer);

    const { isInfected, viruses } = await clam.scanStream(bufferStream);

    if (isInfected) {
      defaultLog.warn(`File is infected with: ${viruses.join(', ')}`);
      return false;
    }

    defaultLog.info('File passed virus scan');
    return true;
  } catch (err) {
    defaultLog.warn(`ClamAV service: ${serviceHost}:${servicePort} scan failed: ${err.message}`);
    // Reset scanner instance on error so it can be re-initialized
    clamScanner = null;
    return false;
  }
};

exports.getSkipLimitParameters = function (pageSize, pageNum) {
  const params = {};

  var ps = DEFAULT_PAGESIZE; // Default
  if (pageSize && pageSize.value !== undefined) {
    if (pageSize.value > 0) {
      ps = Math.min(pageSize.value, MAX_PAGESIZE);
    }
  }
  if (pageNum && pageNum.value !== undefined) {
    if (pageNum.value >= 0) {
      params.skip = (pageNum.value * ps);
      params.limit = ps;
    }
  }
  return params;
};

// Staff writes pass `args` so the action reaches the audit trail, actor off the Keycloak token; reads
// never do. `projectId` groups a project's children; a Project passes none, its objId is the project.
exports.recordAction = async function (action, meta, payload, objId = null, args = null, projectId = null){
  // Call sites spell the same verb 'Put' and 'put', which split every report bucket that groups on
  // action. Lowercased here, once, so both sinks agree and the readers can match one casing.
  const lowerAction = typeof action === 'string' ? action.toLowerCase() : action;

  // Fired before the save so a Mongo failure does not also lose the remote row; the two sinks are
  // independent.
  if (args) {
    analytics.auditFromRequest(args, lowerAction, { type: meta, id: objId, projectId: projectId });
  }

  var Audit = mongoose.model('Audit');
  var audit = new Audit({
    _objectSchema: 'Query',
    action: lowerAction,
    meta: meta,
    objId: objId,
    performedBy: payload,
    timestamp: Date.now(),
  });
  return await audit.save();
};

// _id breaks ties so a row cannot show on two pages or none.
const withIdTiebreak = (sort) => ('_id' in sort ? sort : { ...sort, _id: 1 });
exports.withIdTiebreak = withIdTiebreak;

exports.runDataQuery = async function (modelType, role, query, fields, sortWarmUp, sort, skip, limit, count, preQueryPipelineSteps, populateProponent = false, postQueryPipelineSteps = false, populateProject = false, gateOnParentRead = false) {
  // Resolved before the pipeline is built so the gate stays a plain $match. A failure here throws
  // rather than dropping the gate.
  const unreadableParents = gateOnParentRead ? await parentRead.unreadableParentIds(role) : [];

  return new Promise(function (resolve, reject) {
    var theModel = mongoose.model(modelType);
    var projection = {};

    // Fields we always return
    var defaultFields = ['_id',
      'code',
      'proponent',
      'tags',
      'read'];
    defaultFields.forEach(function (f) {
      projection[f] = 1;
    });

    // Add requested fields - sanitize first by including only those that we can/want to return
    if (Array.isArray(fields)) {
      fields.forEach(function (f) {
        projection[f] = 1;
      });
    }

    var aggregations = [
      {
        '$match': query
      },
      // Hide records whose parent the caller cannot read. The $redact below only sees each
      // record's own read[], so without this a published child under an unpublished parent leaks.
      ...parentRead.parentReadMatch(unreadableParents),
      (populateProject && modelType !== 'Project') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'project',
          'foreignField': '_id',
          'as': 'project'
        }
      },
      (populateProject && modelType !== 'Project') && {
        '$unwind': {
          'path': '$project',
          'preserveNullAndEmptyArrays': true
        }
      },
      // To unpack the legislation data into the project key
      (modelType === 'Project') && {
        $addFields: {
          'default': legislationSwitch()
        }
      },
      (modelType === 'Project') &&  {
        '$addFields': {
          'default.pins': '$pins',
          'default.pinsHistory': '$pinsHistory',
          'default.pinsRead': '$pinsRead',
          'default._id': '$_id',
          "default.projectCAC": '$projectCAC',
          "default.projectCACPublished": '$projectCACPublished',
          "default.cacEmail": '$cacEmail',
          'default.read': '$read'
        }
      },
      // Add the featuredDocuments to the default group
      (modelType === 'Project') &&  {
        '$addFields': {
          'default.featuredDocuments': '$featuredDocuments'
        }
      },
      (modelType === 'Project') && {
        '$replaceRoot': { newRoot:  '$default' }
      },
      (modelType === 'Project') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'currentPhaseName',
          'foreignField': '_id',
          'as': 'currentPhaseName'
        }
      },
      (modelType === 'Project') && {
        '$unwind': {
          'path': '$currentPhaseName',
          'preserveNullAndEmptyArrays': true
        }
      },
      (modelType === 'Project') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'CEAAInvolvement',
          'foreignField': '_id',
          'as': 'CEAAInvolvement'
        }
      },
      (modelType === 'Project') && {
        '$unwind': {
          'path': '$CEAAInvolvement',
          'preserveNullAndEmptyArrays': true
        }
      },
      (modelType === 'Project') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'eacDecision',
          'foreignField': '_id',
          'as': 'eacDecision'
        }
      },
      (modelType === 'Project') && {
        '$unwind': {
          'path': '$eacDecision',
          'preserveNullAndEmptyArrays': true
        }
      },
      // Populate Recent Activity PCP and projectNotification (RecentActivity only)
      (modelType === 'RecentActivity') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'pcp',
          'foreignField': '_id',
          'as': 'pcp'
        }
      },
      (modelType === 'RecentActivity') && {
        '$unwind': {
          'path': '$pcp',
          'preserveNullAndEmptyArrays': true
        }
      },
      (modelType === 'RecentActivity') && {
        '$lookup': {
          'from': 'epic',
          'localField': 'project._id',
          'foreignField': '_id',
          'as': 'projectNotification'
        }
      },
      (modelType === 'RecentActivity') && {
        '$unwind': {
          'path': '$projectNotification',
          'preserveNullAndEmptyArrays': true
        }
      },
      //Unpack the default key inside a nested call with project data
      // To unpack the legislation data into the project key
      (modelType !== 'Project' && populateProject) && {
        $addFields: {
          'project.default': legislationSwitch('project.')
        }
      },
      (modelType !== 'Project' && populateProject) &&  {
        '$addFields': {
          'project.default.pins': '$project.pins',
          'project.default.pinsHistory': '$project.pinsHistory',
          'project.default.pinsRead': '$project.pinsRead',
          'project.default._id': '$project._id',
          'project.default.read': '$project.read'
        }
      },
      (modelType === 'Project' & populateProject) &&  {
        '$addFields': {
          'default.featuredDocuments': '$featuredDocuments'
        }
      },
      (modelType !== 'Project' && populateProject) && {
        '$addFields': {
          'project': '$project.default'
        },
      },
      // Add our projection after we have reformatted project
      {
        '$project': projection
      },
      populateProponent && {
        '$lookup': {
          'from': 'epic',
          'localField': 'proponent',
          'foreignField': '_id',
          'as': 'proponent'
        }
      },
      populateProponent && {
        '$unwind': {
          'path': '$proponent',
          'preserveNullAndEmptyArrays': true
        }
      },
      postQueryPipelineSteps,
      {
        $redact: {
          $cond: {
            if: {
              // This way, if read isn't present, we assume public no roles array.
              $and: [
                { $cond: { if: '$read', then: true, else: false } },
                {
                  $anyElementTrue: {
                    $map: {
                      input: '$read',
                      as: 'fieldTag',
                      in: { $setIsSubset: [['$$fieldTag'], role] }
                    }
                  }
                }
              ]
            },
            then: '$$KEEP',
            else: {
              $cond: { if: '$read', then: '$$PRUNE', else: '$$PRUNE' }
            }
          }
        }
      },

      sortWarmUp, // Used to setup the sort if a temporary projection is needed.

      (sort && Object.keys(sort).length > 0) ? { $sort: withIdTiebreak(sort) } : null,

      sort ? { $project: projection } : null, // Reset the projection just in case the sortWarmUp changed it.

      // $facet runs count and pagination together without holding the full result set in memory.
      count && {
        $facet: {
          total_items: [{ $count: 'total_items' }],
          results: [
            skip != null ? { $skip: skip } : null,
            { $limit: limit || MAX_LIMIT }
          ].filter(Boolean)
        }
      },
      // Unwrap the count array produced by $facet into a plain number.
      count && {
        $addFields: {
          total_items: { $ifNull: [{ $arrayElemAt: ['$total_items.total_items', 0] }, 0] }
        }
      },
      !count &&{ $skip: skip || 0 },
      !count &&{ $limit: limit || MAX_LIMIT }
    ].filter(Boolean);

    // Pre-pend the aggregation with other pipeline steps if we are joining on another datasource
    if (preQueryPipelineSteps && preQueryPipelineSteps.length > 0) {
      for (let step of preQueryPipelineSteps) {
        aggregations.unshift(step);
      }
    }

    let collation = {
      locale: 'en',
      strength: 2
    };

    theModel.aggregate(aggregations)
      .collation(collation)
      .exec()
      .then(resolve, reject);
  });
};

const STAFF_ONLY_PROJECT_FIELDS = ['cacMembers', 'pinsHistory', 'updatedBy', 'write', 'delete'];

// read and pinsRead stay: the eagle-demi seed reads both from the anonymous Project search.
function stripStaffOnlyProjectFields(project) {
  if (!project || typeof project !== 'object') {
    return;
  }
  STAFF_ONLY_PROJECT_FIELDS.forEach(function (field) {
    delete project[field];
  });
  if (project.projectCACPublished !== true) {
    delete project.cacEmail;
  }
}

exports.filterData = function (collection, data, roles) {
  if (roles.includes('sysadmin') || roles.includes('staff')) {
    return data;
  }

  // Any dataset may embed its populated project, so this runs whatever the collection.
  data.forEach(function (item) {
    (item.searchResults || [item]).forEach(function (row) {
      stripStaffOnlyProjectFields(row.project);
      // Public recentActivity looks up projectNotification by project._id, so most rows get the raw Project here.
      if (row.projectNotification && row.projectNotification._schemaName === 'Project') {
        stripStaffOnlyProjectFields(row.projectNotification);
      }
    });
  });

  // We don't return these fields for non-admins.
  if (collection === 'Project') {
    data.forEach(function (item) {
      delete item.review180Start;
      delete item.review45Start;
      delete item.reviewSuspensions;
      delete item.reviewExtensions;
      (item.searchResults || [item]).forEach(stripStaffOnlyProjectFields);
    });
    return data;
  } else if (collection === 'Organization') {
    // A search returns facet rows wrapping the organizations; an item read returns the organization itself.
    data.forEach(function (item) {
      (item.searchResults || [item]).forEach(function (organization) {
        delete organization.description;
        delete organization.postal;
        delete organization.address1;
        delete organization.address2;
      });
    });
    return data;
  } else {
    return data;
  }
};

// Generates all unique search terms up to a word limit.
exports.generateSearchTerms = function (name, maxWordLimit) {
  if (!name) {
    return;
  }

  let searchTerms = [];

  // Split the name into words.
  const words = name.trim().split(/\s+/);
  const wordLimit = words.length < maxWordLimit ? words.length : maxWordLimit;

  for (let i = 0; i < wordLimit; i++) {
    const wordTerms = getWordSearchTerms(words[i]);
    searchTerms = [...searchTerms, ...wordTerms];
  }

  // Remove any duplicate terms by casting to a set and then back to an array.
  const filteredTerms = [...new Set(searchTerms)];

  return filteredTerms;
};

// Gets all search terms for a single word.
const getWordSearchTerms = (word) => {
  const searchTerms = [];

  // Start terms at 2 letters in length. Do not want to search on single letter.
  for (let i = 2; i <= word.length; i++) {
    searchTerms.push(word.substring(0, i));
  }

  return searchTerms;
};

/**
 * Fetch a URL and return it as a Node Readable stream.
 * @param {string} url - The URL to fetch
 * @returns {Promise<import('stream').Readable>}
 */
exports.getUrlAsStream = async function (url) {
  const { Readable } = require('stream');
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch URL: ${url}, status: ${response.status}`);
  }
  return Readable.fromWeb(response.body);
};

