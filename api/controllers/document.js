const defaultLog      = require('winston').loggers.get('default');
const mongoose        = require('mongoose');
const mime            = require('mime-types');
const crypto          = require('crypto');
const fs              = require('fs');
const uploadDir       = process.env.UPLOAD_DIRECTORY || './uploads/';
const constants       = require('../helpers/constants');
const Actions         = require('../helpers/actions');
const Utils           = require('../helpers/utils');
const MinioController = require('../helpers/minio');
const demiPush        = require('../helpers/demiPush');
const documentPublish = require('../helpers/documentPublish');
const updateImages    = require('../helpers/updateImages');
const updateRules     = require('../helpers/updateRules');
const analytics       = require('../helpers/analytics');

const ENABLE_VIRUS_SCANNING = process.env.ENABLE_VIRUS_SCANNING ? process.env.ENABLE_VIRUS_SCANNING.toLowerCase() == 'true' : false;

const ALLOWED_FIELDS = [
  'displayName',
  '_addedBy',
  'documentFileName',
  'internalExt',
  'internalOriginalName',
  'labels',
  'documentType',
  'datePosted',
  'dateUploaded',
  'dateReceived',
  'documentFileSize',
  'documentSource',
  'eaoStatus',
  'internalURL',
  'internalMime',
  'internalSize',
  'checkbox',
  'project',
  'type',
  'documentAuthor',
  'documentAuthorType',
  'milestone',
  'projectPhase',
  'legislation',
  'description',
  'keywords',
  'isPublished',
  'isFeatured',
  'sortOrder',
  'publicHitCount',
  'secureHitCount',
  'contentExtractedAt',
  'extractionMethod',
  'contentPageCount'
];

// Kept so the stored object can later be checked against what was uploaded, even after it is rewritten.
function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// A stored documentFileName can hold anything an uploader typed, including CR, LF and quotes,
// which Node rejects in a header value (ERR_INVALID_CHAR).
function cleanFileNameForHeader(fileName) {
  return encodeURIComponent(fileName).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\\/g, '_').replace(/\//g, '_').replace(/%2F/g, '_').replace(/ /g, '_');
}

exports.protectedOptions = function (args, res,) {
  res.status(200).send();
};

exports.publicGet = async function (args, res,) {
  // Build match query if on docId route
  var query = {};
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    query = Utils.buildQuery('_id', args.swagger.params.docId.value, query);
  } else if (args.swagger.params.docIds && args.swagger.params.docIds.value && args.swagger.params.docIds.value.length > 0) {
    query = Utils.buildQuery('_id', args.swagger.params.docIds.value);
  } else {
    // A listing leaves out Update form images; asking for one by id still finds it.
    query.documentSource = { $ne: updateRules.IMAGE_SOURCE };
  }
  if (args.swagger.params.project && args.swagger.params.project.value) {
    query = Utils.buildQuery('project', args.swagger.params.project.value, query);
  }

  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  try {
    var data = await Utils.runDataQuery('Document',
      ['public'],
      query,
      Utils.sanitizeFields(args.swagger.params.fields.value, ALLOWED_FIELDS), // Fields
      null, // sort warmup
      null, // sort
      null, // skip
      null, // limit
      false, // count
      null,  // pre-query pipeline steps
      false, // populate proponent
      false, // post-query pipeline steps
      false, // populate project
      true); // hide documents whose parent project or notification is not public
    defaultLog.info('Got document(s):', data);
    Utils.recordAction('Get', 'Document', 'public', args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null);
    return Actions.sendResponse(res, 200, data);
  } catch (e) {
    defaultLog.error(`Error: ${e.message}`);
    return Actions.sendResponse(res, 400, e);
  }
};

exports.protectedHead = function (args, res) {
  defaultLog.debug('Roles:', args.swagger.params.auth_payload.realm_access.roles);

  // Build match query if on docId route
  var query = {};
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    query = Utils.buildQuery('_id', args.swagger.params.docId.value, query);
  }
  if (args.swagger.params._application && args.swagger.params._application.value) {
    query = Utils.buildQuery('_application', args.swagger.params._application.value, query);
  }
  if (args.swagger.params._comment && args.swagger.params._comment.value) {
    query = Utils.buildQuery('_comment', args.swagger.params._comment.value, query);
  }
  // Unless they specifically ask for it, hide deleted results.
  if (args.swagger.params.isDeleted && args.swagger.params.isDeleted.value != undefined) {
    Object.assign(query, { isDeleted: args.swagger.params.isDeleted.value });
  }

  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  return Utils.runDataQuery('Document',
    args.swagger.params.auth_payload.realm_access.roles,
    query,
    ['_id',
      'read'], // Fields
    null, // sort warmup
    null, // sort
    null, // skip
    null, // limit
    true,  // count
    null,  // pre-query pipeline steps
    false, // populate proponent
    false, // post-query pipeline steps
    false, // populate project
    true) // hide documents whose parent project or notification the caller cannot read
    .then(function (data) {
      Utils.recordAction('Head', 'Document', args.swagger.params.auth_payload.preferred_username, args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null);
      // /api/commentperiod/ route, return 200 OK with 0 items if necessary
      if (!(args.swagger.params.docId && args.swagger.params.docId.value) || (data && data.length > 0)) {
        res.setHeader('x-total-count', data && data.length > 0 ? data[0].total_items : 0);
        return Actions.sendResponse(res, 200, data);
      } else {
        return Actions.sendResponse(res, 404, data);
      }
    });
};

exports.protectedGet = async function (args, res) {
  defaultLog.info('Getting document(s)');
  if (args.swagger.params.docId && args.swagger.params.docId.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  var query = {}, skip = null, limit = null, count = false;

  // Build match query if on docId route
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    Object.assign(query, { _id: new mongoose.Types.ObjectId(args.swagger.params.docId.value) });
  } else if (args.swagger.params.docIds && args.swagger.params.docIds.value && args.swagger.params.docIds.value.length > 0) {
    query = Utils.buildQuery('_id', args.swagger.params.docIds.value);
  } else {
    query.documentSource = { $ne: updateRules.IMAGE_SOURCE };
  }

  if (args.swagger.params.project && args.swagger.params.project.value) {
    query = Utils.buildQuery('project', args.swagger.params.project.value, query);
  }

  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  try {
    var data = await Utils.runDataQuery('Document',
      args.swagger.params.auth_payload.realm_access.roles,
      query,
      Utils.sanitizeFields(args.swagger.params.fields.value, ALLOWED_FIELDS), // Fields
      null, // sort warmup
      null, // sort
      skip, // skip
      limit, // limit
      count, // count
      null,  // pre-query pipeline steps
      false, // populate proponent
      false, // post-query pipeline steps
      false, // populate project
      true); // hide documents whose parent project or notification the caller cannot read
    Utils.recordAction('Get', 'Document', args.swagger.params.auth_payload.preferred_username, args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null);
    defaultLog.info('Got document(s):', data);
    return Actions.sendResponse(res, 200, data);
  } catch (e) {
    defaultLog.error(`Error: ${e.message}`);
    return Actions.sendResponse(res, 400, e);
  }
};

exports.publicDownload = function (args, res) {
  // Build match query if on docId route
  var query = {};
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    query = Utils.buildQuery('_id', args.swagger.params.docId.value, query);
  } else {
    return Actions.sendResponse(res, 404, {});
  }
  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  return Utils.runDataQuery('Document',
    ['public'],
    query,
    ['internalURL', 'documentFileName', 'internalMime', 'internalExt'], // Fields
    null, // sort warmup
    null, // sort
    null, // skip
    null, // limit
    false, // count
    null,  // pre-query pipeline steps
    false, // populate proponent
    false, // post-query pipeline steps
    false, // populate project
    true) // hide documents whose parent project or notification the caller cannot read
    .then(function (data) {
      if (data && data.length === 1) {
        var blob = data[0];

        var fileName = blob.documentFileName;
        var fileType = blob.internalExt;
        if (fileName.slice(- fileType.length) !== fileType) {
          fileName = fileName + '.' + fileType;
        }
        var fileMeta;

        // Allow override
        if (args.swagger.params.filename) {
          fileName = args.swagger.params.filename.value;
        }

        // clean the filename
        fileName = cleanFileNameForHeader(fileName);
        // update document public hit count

        mongoose.model('Document').findById(args.swagger.params.docId.value)
          .then(doc => {
            doc.publicHitCount++;
            doc.save();
          });

        // check if the file exists in Minio
        return MinioController.statObject(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL)
          .then(function (objectMeta) {
            fileMeta = objectMeta;
            // get the download URL
            return MinioController.getPresignedGETUrl(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL);
          }, function () {
            return Actions.sendResponse(res, 404, {});
          })
          .then(function (docURL) {
            // Rejection handler already sent 404 (real MinIO, file not found) — bail out.
            if (res.headersSent) return;
            // Mock MinIO: statObject resolved with undefined instead of rejecting.
            if (!fileMeta) {
              return Actions.sendResponse(res, 404, {});
            }
            Utils.recordAction('Download', 'Document', 'public', args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null);
            analytics.trackEvent('Document Downloaded', { document_id: String(blob._id) });
            
            const allowedInlineMimes = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg'];
            let contentType = fileMeta.metaData['content-type'] || 'application/octet-stream';
            let disposition = 'inline';

            if (!allowedInlineMimes.includes(contentType)) {
              contentType = 'application/octet-stream';
              disposition = 'attachment';
            }

            res.setHeader('Content-Length', fileMeta.size);
            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Disposition', disposition + ';filename="' + fileName + '"');
            return Utils.getUrlAsStream(docURL)
              .then(stream => stream.pipe(res));
          });
      } else {
        return Actions.sendResponse(res, 404, {});
      }
    });
};

exports.protectedDownload = function (args, res) {
  var self = this;
  self.scopes = args.swagger.params.auth_payload.realm_access.roles;

  defaultLog.debug('Roles:', args.swagger.params.auth_payload.realm_access.roles);

  // Build match query if on docId route
  var query = {};
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    query = Utils.buildQuery('_id', args.swagger.params.docId.value, query);
  }
  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  return Utils.runDataQuery('Document',
    args.swagger.params.auth_payload.realm_access.roles,
    query,
    ['internalURL', 'documentFileName', 'internalMime', 'internalExt'], // Fields
    null, // sort warmup
    null, // sort
    null, // skip
    null, // limit
    false, // count
    null,  // pre-query pipeline steps
    false, // populate proponent
    false, // post-query pipeline steps
    false, // populate project
    true) // hide documents whose parent project or notification the caller cannot read
    .then(function (data) {
      if (data && data.length === 1) {
        var blob = data[0];

        var fileName = blob.documentFileName;
        var fileType = blob.internalExt;
        if (fileName.slice(- fileType.length) !== fileType) {
          fileName = fileName + '.' + fileType;
        }
        var fileMeta;

        // update document secure hit count
        mongoose.model('Document').findById(args.swagger.params.docId.value)
          .then(doc => {
            doc.secureHitCount++;
            doc.save();
          });

        // check if the file exists in Minio
        return MinioController.statObject(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL)
          .then(function (objectMeta) {
            fileMeta = objectMeta;
            // get the download URL
            return MinioController.getPresignedGETUrl(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL);
          }, function () {
            return Actions.sendResponse(res, 404, {});
          })
          .then(function (docURL) {
            // Rejection handler already sent 404 (real MinIO, file not found) — bail out.
            if (res.headersSent) return;
            // Mock MinIO: statObject resolved with undefined instead of rejecting.
            if (!fileMeta) {
              return Actions.sendResponse(res, 404, {});
            }
            Utils.recordAction('Download', 'Document', args.swagger.params.auth_payload.preferred_username, args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null);
            analytics.trackEvent('Document Downloaded', { document_id: String(blob._id) }, { userId: args.swagger.params.auth_payload.sub });
            // stream file from Minio to client
            res.setHeader('Content-Length', fileMeta.size);
            res.setHeader('Content-Type', fileMeta.metaData['content-type']);
            res.setHeader('Content-Disposition', 'attachment;filename="' + encodeURIComponent(fileName) + '"');
            return Utils.getUrlAsStream(docURL)
              .then(stream => stream.pipe(res));
          });
      } else {
        return Actions.sendResponse(res, 404, {});
      }
    });
};

exports.protectedOpen = function (args, res) {
  var self = this;
  self.scopes = args.swagger.params.auth_payload.realm_access.roles;

  defaultLog.debug('Roles:', args.swagger.params.auth_payload.realm_access.roles);

  // Build match query if on docId route
  var query = {};
  if (args.swagger.params.docId && args.swagger.params.docId.value) {
    query = Utils.buildQuery('_id', args.swagger.params.docId.value, query);
  }
  // Set query type
  Object.assign(query, { '_schemaName': 'Document' });

  return Utils.runDataQuery('Document',
    args.swagger.params.auth_payload.realm_access.roles,
    query,
    ['internalURL', 'documentFileName', 'internalMime', 'internalExt'], // Fields
    null, // sort warmup
    null, // sort
    null, // skip
    null, // limit
    false, // count
    null,  // pre-query pipeline steps
    false, // populate proponent
    false, // post-query pipeline steps
    false, // populate project
    true) // hide documents whose parent project or notification the caller cannot read
    .then(function (data) {
      if (data && data.length === 1) {
        var blob = data[0];

        var fileName = blob.documentFileName;
        var fileType = blob.internalExt;
        if (fileName.slice(- fileType.length) !== fileType) {
          fileName = fileName + '.' + fileType;
        }

        // Allow override
        if (args.swagger.params.filename) {
          fileName = args.swagger.params.filename.value;
        }

        // clean the filename
        fileName = cleanFileNameForHeader(fileName);

        var fileMeta;

        // update document secure hit count
        mongoose.model('Document').findById(args.swagger.params.docId.value)
          .then(doc => {
            doc.secureHitCount++;
            doc.save();
          });

        // check if the file exists in Minio
        return MinioController.statObject(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL)
          .then(function (objectMeta) {
            fileMeta = objectMeta;
            // get the download URL
            return MinioController.getPresignedGETUrl(MinioController.BUCKETS.DOCUMENTS_BUCKET, blob.internalURL);
          }, function () {
            return Actions.sendResponse(res, 404, {});
          })
          .then(function (docURL) {
            if (fileMeta) {
              Utils.recordAction(
                'Open',
                'Document',
                args.swagger.params.auth_payload.preferred_username,
                args.swagger.params.docId && args.swagger.params.docId.value ? args.swagger.params.docId.value : null
              );
              const allowedInlineMimes = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg'];
              let contentType = fileMeta.metaData['content-type'] || 'application/octet-stream';
              let disposition = 'inline';

              if (!allowedInlineMimes.includes(contentType)) {
                contentType = 'application/octet-stream';
                disposition = 'attachment';
              }

              res.setHeader('Content-Length', fileMeta.size);
              res.setHeader('Content-Type', contentType);
              res.setHeader('Content-Disposition', disposition + ';filename="' + fileName + '"');

              return Utils.getUrlAsStream(docURL)
                .then(stream => stream.pipe(res));
            }
          });
      } else {
        return Actions.sendResponse(res, 404, {});
      }
    });
};

//  Create a new document
// The admin upload form sends the string "null" for these when they are empty.
const NULLABLE_ID_FIELDS = ['milestone', 'type', 'documentAuthorType', 'projectPhase'];

// The id sent for a ref field, or null when none was sent.
function optionalId(name, value) {
  return !value || (value === 'null' && NULLABLE_ID_FIELDS.includes(name)) ? null : value;
}

exports.protectedPost = async function (args, res) {
  defaultLog.info('Creating new protected document object');
  var project = args.swagger.params.project.value;
  var _comment = args.swagger.params._comment.value;

  const badId = ['project', '_comment', ...NULLABLE_ID_FIELDS].find(name => {
    const value = optionalId(name, args.swagger.params[name] && args.swagger.params[name].value);
    return value && !Utils.isObjectIdString(value);
  });
  if (badId) {
    defaultLog.warn('Protected file upload rejected: %s is not an id', badId);
    return Actions.sendResponse(res, 400, { });
  }

  var upfile = args.swagger.params.upfile.value;
  const MAX_FILE_SIZE = 3 * 1024 * 1024 * 1024; // 3GB
  if (upfile.size > MAX_FILE_SIZE) {
    defaultLog.warn('Protected file upload rejected: exceeds 3GB limit (%d bytes)', upfile.size);
    return Actions.sendResponse(res, 400, { message: 'File size exceeds 3GB limit.' });
  }
  const isUpdateImage = args.swagger.params.documentSource && args.swagger.params.documentSource.value === updateRules.IMAGE_SOURCE;
  if (isUpdateImage) {
    if (!project) {
      defaultLog.warn('Update image upload rejected: no project');
      return Actions.sendResponse(res, 400, { message: updateImages.PROJECT_ERROR });
    }
    const uploadError = updateImages.uploadError(upfile, args.swagger.params.documentFileName && args.swagger.params.documentFileName.value);
    if (uploadError) {
      defaultLog.warn('Update image upload rejected: %s (%s, %d bytes)', uploadError, upfile.mimetype, upfile.size);
      return Actions.sendResponse(res, 400, { message: uploadError });
    }
  }

  var guid = crypto.randomUUID();
  var ext = mime.extension(upfile.mimetype);
  var tempFilePath = uploadDir + guid + '.' + ext;

  try {
    // Virus scan
    if (ENABLE_VIRUS_SCANNING) {
      var scanPassed = await Utils.avScan(upfile.buffer);
      if (!scanPassed) {
        defaultLog.warn('File failed virus check.');
        return Actions.sendResponse(res, 400, { 'message': 'File failed virus check.' });
      }
    }

    // Write to temp file and upload to MinIO
    fs.writeFileSync(tempFilePath, upfile.buffer);
    let minioFile;
    try {
      minioFile = await MinioController.putDocument(
        MinioController.BUCKETS.DOCUMENTS_BUCKET, project, args.swagger.params.documentFileName.value, tempFilePath
      );
    } finally {
      fs.unlinkSync(tempFilePath);
    }

    // Build document model
    var Document = mongoose.model('Document');
    var doc = new Document();
    doc.project = new mongoose.Types.ObjectId(project);
    doc._comment = _comment;
    doc._addedBy = args.swagger.params.auth_payload.preferred_username;
    doc._createdDate = new Date();
    doc.read = ['sysadmin', 'staff'];
    doc.write = ['sysadmin', 'staff'];
    doc.delete = ['sysadmin', 'staff'];

    doc.documentFileName = args.swagger.params.documentFileName.value;
    doc.internalOriginalName = args.swagger.params.internalOriginalName.value;
    doc.internalURL = minioFile.path;
    doc.internalExt = minioFile.extension;
    doc.internalSize = upfile.size;
    doc.internalOriginalSha256 = sha256Of(upfile.buffer);
    doc.passedAVCheck = true;
    doc.internalMime = upfile.mimetype;

    let formattedLeg = null;
    if ((args.swagger.params.legislation && typeof args.swagger.params.legislation.value === 'string') ||
        (args.swagger.params.legislation && typeof args.swagger.params.legislation.value === 'number')) {
      formattedLeg = parseInt(args.swagger.params.legislation.value, 10);
    }
    doc.legislation = formattedLeg;

    doc.documentSource = args.swagger.params.documentSource.value;

    doc.displayName = args.swagger.params.displayName.value;
    // An Update image stays private until its Update publishes it.
    if (isUpdateImage) {
      doc.eaoStatus = null;
    } else if (args.swagger.params.eaoStatus && args.swagger.params.eaoStatus.value) {
      doc.eaoStatus = args.swagger.params.eaoStatus.value;
      if (args.swagger.params.eaoStatus.value == 'Published') {
        doc.read.push('public');
      }
    } else {
      doc.eaoStatus = null;
    }

    if (!isUpdateImage && args.swagger.params.publish && args.swagger.params.publish.value === true) {
      doc.read.push('public');
    }

    doc.milestone = args.swagger.params.milestone.value && args.swagger.params.milestone.value !== "null" ? new mongoose.Types.ObjectId(args.swagger.params.milestone.value) : null;
    doc.type = args.swagger.params.type.value && args.swagger.params.type.value !== "null" ? new mongoose.Types.ObjectId(args.swagger.params.type.value) : null;
    doc.documentAuthor = args.swagger.params.documentAuthor.value && args.swagger.params.documentAuthor.value !== "null" ? args.swagger.params.documentAuthor.value : null;
    doc.documentAuthorType = args.swagger.params.documentAuthorType.value && args.swagger.params.documentAuthorType.value !== "null" ? new mongoose.Types.ObjectId(args.swagger.params.documentAuthorType.value) : null;
    doc.dateUploaded = args.swagger.params.dateUploaded.value;
    doc.datePosted = args.swagger.params.datePosted.value;
    doc.description = args.swagger.params.description.value;
    doc.projectPhase = args.swagger.params.projectPhase.value && args.swagger.params.projectPhase.value !== "null" ? new mongoose.Types.ObjectId(args.swagger.params.projectPhase.value) : null;

    try {
      var d = await doc.save();
      defaultLog.info('Saved new document object:', d._id);
      Utils.recordAction('Post', 'Document', args.swagger.params.auth_payload.preferred_username, d._id, args, d.project);
      return Actions.sendMirrored(res, 200, d, demiPush.document(d));
    } catch (saveError) {
      defaultLog.error('Document save failed, rolling back MinIO:', saveError);
      try {
        // A save can report failure after the write landed (a write timeout); then the file is in use.
        if (await Document.exists({ _id: doc._id })) {
          defaultLog.warn('Document %s was stored despite the save error; keeping its file', doc._id);
        } else {
          // internalURL already starts with the project, so it is the whole object key.
          await MinioController.deleteObject(MinioController.BUCKETS.DOCUMENTS_BUCKET, doc.internalURL);
        }
      } catch (rollbackError) {
        defaultLog.error('MinIO rollback of %s failed: %s', doc.internalURL, rollbackError);
      }
      return Actions.sendResponse(res, 400, saveError);
    }
  } catch (e) {
    defaultLog.error(`Error in protectedPost: ${e.message}`);
    delete e['path'];
    return Actions.sendResponse(res, 400, e);
  }
};

const STORED_REQUIRED_TEXT = ['internalURL', 'documentFileName', 'internalExt'];
const STORED_COPIED_FIELDS = ['displayName', 'description', 'documentAuthor', 'datePosted', 'dateUploaded', 'sortOrder'];
const STAT_MISSING_CODES = ['NotFound', 'NoSuchKey'];
const NOTIFICATION_PARENT = 'ProjectNotification';
// eagle-public lists a notification's documents by PROJECT-NOTIFICATION, so the source is never guessed
// under a notification: a comment attachment stored with it would show in that list.
const STORED_SOURCE_PARENTS = {
  PROJECT: ['Project'],
  'PROJECT-NOTIFICATION': [NOTIFICATION_PARENT],
  COMMENT: ['Project', NOTIFICATION_PARENT],
  [updateRules.IMAGE_SOURCE]: ['Project', NOTIFICATION_PARENT]
};

// The object already sits in the bucket under DEMI's key, so nothing is uploaded or removed here.
exports.protectedPostStored = async function (args, res) {
  const body = args.swagger.params.document.value || {};
  const refuse = (code, reason, extra) => {
    defaultLog.warn('Stored document create refused (%d): %s', code, reason);
    return Actions.sendResponse(res, code, { message: reason, ...extra });
  };

  const Document = mongoose.model('Document');
  const doc = new Document();
  if (!body._id || !Utils.applyCreateId(doc, body._id)) {
    return refuse(400, Utils.INVALID_CREATE_ID);
  }
  if (!Utils.isObjectIdString(body.project)) {
    return refuse(400, 'project is not an id');
  }
  const missing = STORED_REQUIRED_TEXT.find(name => typeof body[name] !== 'string' || !body[name].trim());
  if (missing) {
    return refuse(400, `${missing} is required`);
  }
  const badId = ['_comment', ...NULLABLE_ID_FIELDS].find(name => optionalId(name, body[name]) && !Utils.isObjectIdString(body[name]));
  if (badId) {
    return refuse(400, `${badId} is not an id`);
  }
  const source = body.documentSource === undefined || body.documentSource === null ? '' : body.documentSource;
  if (source !== '' && (typeof source !== 'string' || !Object.hasOwn(STORED_SOURCE_PARENTS, source))) {
    return refuse(400, `documentSource must be one of ${Object.keys(STORED_SOURCE_PARENTS).join(', ')}`);
  }

  try {
    let parent = 'Project';
    if (!await mongoose.model('Project').exists({ _id: body.project, _schemaName: 'Project' })) {
      if (!await mongoose.model(NOTIFICATION_PARENT).exists({ _id: body.project, _schemaName: NOTIFICATION_PARENT })) {
        return refuse(400, `project ${body.project} does not exist`);
      }
      parent = NOTIFICATION_PARENT;
    }
    if (source === '' && parent === NOTIFICATION_PARENT) {
      return refuse(400, 'documentSource is required under a project notification');
    }
    if (source !== '' && !STORED_SOURCE_PARENTS[source].includes(parent)) {
      return refuse(400, `documentSource ${source} does not fit a ${parent} parent`);
    }
    doc.documentSource = source;
    // The collation lets the query use idx_document_by_project; object keys are case-sensitive,
    // so the match on internalURL is made exact here.
    const sameKey = await Document.find({ _schemaName: 'Document', project: body.project, internalURL: body.internalURL })
      .collation({ locale: 'en', strength: 2 }).select('internalURL').lean();
    const existing = sameKey.find(row => row.internalURL === body.internalURL);
    if (existing) {
      return refuse(409, `a document already points at ${body.internalURL}`, { _id: String(existing._id) });
    }

    let stat;
    try {
      stat = await MinioController.statObject(MinioController.BUCKETS.DOCUMENTS_BUCKET, body.internalURL);
    } catch (statError) {
      if (!STAT_MISSING_CODES.includes(statError && statError.code)) {
        defaultLog.warn('Stored document %s: stat of %s failed: %s', body._id, body.internalURL, statError && statError.message);
        return Actions.sendResponse(res, 503, { message: 'Document storage could not be reached.' });
      }
    }
    // The mock MinIO resolves undefined where the real one rejects.
    if (!stat) {
      return refuse(400, `object ${body.internalURL} is not in the bucket`);
    }

    doc.project = new mongoose.Types.ObjectId(body.project);
    ['_comment', ...NULLABLE_ID_FIELDS].forEach(name => {
      const value = optionalId(name, body[name]);
      doc[name] = value ? new mongoose.Types.ObjectId(value) : null;
    });
    STORED_COPIED_FIELDS.forEach(name => {
      if (body[name] !== undefined && body[name] !== null) {
        doc[name] = body[name];
      }
    });
    doc.legislation = body.legislation !== undefined && body.legislation !== null ? parseInt(body.legislation, 10) : null;
    doc._addedBy = args.swagger.params.auth_payload.preferred_username;
    doc._createdDate = new Date();
    doc.read = ['sysadmin', 'staff'];
    doc.write = ['sysadmin', 'staff'];
    doc.delete = ['sysadmin', 'staff'];
    doc.eaoStatus = null;
    doc.documentFileName = body.documentFileName;
    doc.internalURL = body.internalURL;
    doc.internalExt = body.internalExt;
    doc.internalSize = stat.size;
    doc.internalMime = (stat.metaData && stat.metaData['content-type']) || '';
    doc.passedAVCheck = body.passedAVCheck === true || body.passedAVCheck === 'true';

    const d = await doc.save();
    defaultLog.info('Saved stored document object:', d._id);
    Utils.recordAction('Post', 'Document', args.swagger.params.auth_payload.preferred_username, d._id, args, d.project);
    return Actions.sendMirrored(res, 200, d, demiPush.document(d));
  } catch (e) {
    if (Utils.isDuplicateKey(e)) {
      defaultLog.info(`Stored document create refused, _id ${doc._id} already exists`);
      return Actions.sendResponse(res, 409, { message: Utils.CREATE_ID_TAKEN });
    }
    if (e instanceof mongoose.Error.ValidationError || e instanceof mongoose.Error.CastError) {
      return refuse(400, e.message);
    }
    defaultLog.error(`Error in protectedPostStored: ${e.message}`);
    return Actions.sendResponse(res, 500, { message: 'The document could not be saved.' });
  }
};

exports.protectedPublish = async function (args, res) {
  var objId = args.swagger.params.docId.value;
  defaultLog.info('Publish Document:', objId);
  if (args.swagger.params.docId && args.swagger.params.docId.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  var Document = require('mongoose').model('Document');
  try {
    var document = await Document.findOne({ _id: objId });
    if (document) {
      // Authz check: Check if user roles intersect with project write roles or if user is sysadmin/staff
      const userRoles = args.swagger.params.auth_payload.realm_access.roles;
      const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
      if (!isAuthorized) {
        return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to publish document' });
      }

      defaultLog.info('Document:', document);
      const pushes = [];
      const published = await documentPublish.publish(document, args.swagger.params.auth_payload.preferred_username, args, pushes);
      return Actions.sendMirrored(res, 200, published, pushes);
    } else {
      defaultLog.info('Couldn\'t find that document!');
      return Actions.sendResponse(res, 404, {});
    }
  } catch (e) {
    return Actions.sendResponse(res, 400, e);
  }
};

exports.protectedUnPublish = async function (args, res) {
  var objId = args.swagger.params.docId.value;
  defaultLog.info('UnPublish Document:', objId);
  if (args.swagger.params.docId && args.swagger.params.docId.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  var Document = require('mongoose').model('Document');
  try {
    var document = await Document.findOne({ _id: objId });
    if (document) {
      // Authz check: Check if user roles intersect with project write roles or if user is sysadmin/staff
      const userRoles = args.swagger.params.auth_payload.realm_access.roles;
      const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
      if (!isAuthorized) {
        return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to unpublish document' });
      }

      defaultLog.info('Document:', document);
      const pushes = [];
      const unPublished = await documentPublish.unPublish(document, args.swagger.params.auth_payload.preferred_username, args, undefined, pushes);
      return Actions.sendMirrored(res, 200, unPublished, pushes);
    } else {
      defaultLog.info('Couldn\'t find that document!');
      return Actions.sendResponse(res, 404, {});
    }
  } catch (e) {
    return Actions.sendResponse(res, 400, e);
  }
};

// Update an existing document
exports.protectedPut = async function (args, res) {
  defaultLog.debug('protectedPut params: %j', args.swagger.params);
  var objId = args.swagger.params.docId.value;
  if (args.swagger.params.docId && args.swagger.params.docId.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  if (args.swagger.params.milestone && args.swagger.params.milestone.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.milestone.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  if (args.swagger.params.type && args.swagger.params.type.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.type.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  if (args.swagger.params.documentAuthorType && args.swagger.params.documentAuthorType.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.documentAuthorType.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  if (args.swagger.params.projectPhase && args.swagger.params.projectPhase.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.projectPhase.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  var obj = {};
  defaultLog.info('Put document:', objId);

  obj._updatedBy = args.swagger.params.auth_payload.preferred_username;

  if (args.swagger.params.displayName && args.swagger.params.displayName.value ) {
    obj.displayName = args.swagger.params.displayName.value;
  }
  if ( args.swagger.params.milestone && args.swagger.params.milestone.value ) {
    obj.milestone = new mongoose.Types.ObjectId(args.swagger.params.milestone.value);
  }
  if ( args.swagger.params.type && args.swagger.params.type.value ) {
    obj.type = new mongoose.Types.ObjectId(args.swagger.params.type.value);
  }
  if ( args.swagger.params.documentAuthorType && args.swagger.params.documentAuthorType.value ) {
    obj.documentAuthorType = new mongoose.Types.ObjectId(args.swagger.params.documentAuthorType.value);
  }
  if ( args.swagger.params.projectPhase && args.swagger.params.projectPhase.value ) {
    obj.projectPhase = new mongoose.Types.ObjectId(args.swagger.params.projectPhase.value);
  }
  if ( args.swagger.params.dateUploaded && args.swagger.params.dateUploaded.value ) {
    obj.dateUploaded = args.swagger.params.dateUploaded.value;
  }
  if ( args.swagger.params.datePosted && args.swagger.params.datePosted.value ) {
    obj.datePosted = args.swagger.params.datePosted.value;
  }
  if ( args.swagger.params.description && args.swagger.params.description.value ) {
    obj.description = args.swagger.params.description.value;
  }
  if ( args.swagger.params.keywords && args.swagger.params.keywords.value ) {
    obj.keywords = args.swagger.params.keywords.value;
  }
  if ( args.swagger.params.legislation && args.swagger.params.legislation.value ) {
    obj.legislation = parseInt(args.swagger.params.legislation.value, 10);
  }
  // only order application documents for now
  if ( args.swagger.params.sortOrder && args.swagger.params.sortOrder.value ) {
    obj.sortOrder = args.swagger.params.sortOrder.value;
  }
  if ( args.swagger.params.eaoStatus && args.swagger.params.eaoStatus.value ){
    obj.eaoStatus = args.swagger.params.eaoStatus.value;
  }
  if (args.swagger.params.eaoStatus && args.swagger.params.eaoStatus.value === 'Published') {
    obj.read = ['public', 'staff', 'sysadmin'];
  } else if (args.swagger.params.eaoStatus && args.swagger.params.eaoStatus.value === 'Rejected') {
    obj.read = ['staff', 'sysadmin'];
  }

  // TODO Not Yet
  // obj.labels = JSON.parse(args.swagger.params.labels.value);

  defaultLog.info('ObjectID:', objId);

  // Update who did this?

  var Document = mongoose.model('Document');

  try {
    var existingDoc = await Document.findById(objId);
    if (!existingDoc) {
      return Actions.sendResponse(res, 404, {});
    }

    const userRoles = args.swagger.params.auth_payload.realm_access.roles;
    const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
    if (!isAuthorized) {
      return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to modify document' });
    }

    var doc = await Document.findOneAndUpdate({ _id: objId }, obj, { upsert: false, returnDocument: 'after' });
    if (doc) {
      Utils.recordAction('Put', 'Document', args.swagger.params.auth_payload.preferred_username, objId, args, doc.project);
      defaultLog.info('Document updated:', doc);
      return Actions.sendMirrored(res, 200, doc, demiPush.document(doc));
    } else {
      defaultLog.info('Couldn\'t find that object!');
      return Actions.sendResponse(res, 404, {});
    }
  } catch (e) {
    defaultLog.error(`Error: ${e.message}`);
    return Actions.sendResponse(res, 400, e);
  }
};

//  Delete a Document
exports.protectedDelete = async function (args, res) {
  var objId = args.swagger.params.docId.value;
  defaultLog.info('Delete Document:', objId);
  if (args.swagger.params.docId && args.swagger.params.docId.value && !mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
    return Actions.sendResponse(res, 400, { });
  }
  var Document = require('mongoose').model('Document');
  try {
    var existingDoc = await Document.findById(objId);
    if (!existingDoc) {
      return Actions.sendResponse(res, 404, {});
    }

    const userRoles = args.swagger.params.auth_payload.realm_access.roles;
    const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
    if (!isAuthorized) {
      return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to delete document' });
    }

    var doc = await Document.findOneAndDelete({ _id: objId });
    // A hard delete is invisible to the mirror otherwise: there is no later write to push. Sent
    // before the Minio delete so a storage failure cannot leave DEMI serving a document Mongo lost.
    const push = demiPush.document(doc, { isDeleted: true });
    defaultLog.info('Deleting document %s from minio', doc && doc.internalURL);
    await MinioController.deleteDocument(MinioController.BUCKETS.DOCUMENTS_BUCKET, doc.project, doc.internalURL);
    Utils.recordAction('Delete', 'Document', args.swagger.params.auth_payload.preferred_username, objId, args, doc.project);
    return Actions.sendMirrored(res, 200, {}, push);
  } catch (e) {
    defaultLog.error('Error deleting document %s: %s', objId, e.message);
    return Actions.sendResponse(res, 400, e);
  }
};

exports.featureDocument = async function (args, res) {
  try {
    if (args.swagger.params.docId && args.swagger.params.docId.value) {
      if (!mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
        return Actions.sendResponse(res, 400, { });
      }
      let document = await mongoose.model('Document').findById(new mongoose.Types.ObjectId(args.swagger.params.docId.value));
      if (!document) {
        return Actions.sendResponse(res, 404, { status: 404, message: 'Document does not exist'});
      }

      const userRoles = args.swagger.params.auth_payload.realm_access.roles;
      const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
      if (!isAuthorized) {
        return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to modify document' });
      }

      let project = await mongoose.model('Project').findById(new mongoose.Types.ObjectId(document.project));

      if(project) {
        let featuredDocumentsCount = await mongoose.model('Document').countDocuments({ project: project._id, isFeatured: true });

        // Move the magic number into a config
        if(featuredDocumentsCount < constants.MAX_FEATURE_DOCS) {
          document.isFeatured = true;
          let result = await document.save();

          return Actions.sendMirrored(res, 200, result, demiPush.document(result));
        } else {
          return Actions.sendResponse(res, 403, { status: 403, message: 'Feature document limit reached', limit: constants.MAX_FEATURE_DOCS});
        }
      }
    }

    return Actions.sendResponse(res, 404, { status: 404, message: 'Document does not exist'});
  } catch(e) {
    return Actions.sendResponse(res, 500, {});
  }
};

exports.unfeatureDocument = async function (args, res) {
  try {
    if (args.swagger.params.docId && args.swagger.params.docId.value) {
      if (!mongoose.Types.ObjectId.isValid(args.swagger.params.docId.value)) {
        return Actions.sendResponse(res, 400, { });
      }
      let document = await mongoose.model('Document').findById(new mongoose.Types.ObjectId(args.swagger.params.docId.value));
      if (!document) {
        return Actions.sendResponse(res, 404, {});
      }

      const userRoles = args.swagger.params.auth_payload.realm_access.roles;
      const isAuthorized = userRoles.includes('sysadmin') || userRoles.includes('staff');
      if (!isAuthorized) {
        return Actions.sendResponse(res, 403, { message: 'Access Denied: Insufficient permissions to modify document' });
      }

      document.isFeatured = false;
      let result = await document.save();

      return Actions.sendMirrored(res, 200, result, demiPush.document(result));
    }

    return Actions.sendResponse(res, 404, {});
  } catch(e) {
    return Actions.sendResponse(res, 500, {});
  }
};
